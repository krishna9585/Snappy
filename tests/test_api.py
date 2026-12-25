"""End-to-end tests for Snappy API, database persistence, history forwarding, and errors."""

from collections.abc import AsyncIterator, Sequence
import json
from pathlib import Path

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.config import Settings
from app.database import Base, create_db_engine
from app.gemini_service import (
    GeminiService,
    GeminiServiceError,
    SNAPPY_SYSTEM_PROMPT,
    build_gemini_contents,
)
from app.main import app, get_db, get_gemini_service, get_session_factory
from app.models import Message


class FakeGeminiService(GeminiService):
    """Test double that records conversation history sent to Gemini and yields chunks."""

    def __init__(
        self,
        settings: Settings,
        chunks: list[str] | None = None,
        fail_with: GeminiServiceError | None = None,
    ) -> None:
        super().__init__(settings=settings)
        self.chunks = chunks or ["Step 1: ", "Hello! ", "I am Snappy."]
        self.fail_with = fail_with
        self.recorded_histories: list[list[tuple[str, str]]] = []

    def ensure_configured(self) -> None:
        if not self.settings.is_gemini_configured:
            raise GeminiServiceError(
                "GEMINI_API_KEY is not configured.",
                code=503,
                retryable=False,
                status_code=503,
            )

    async def stream_response(self, messages: Sequence[Message]) -> AsyncIterator[str]:
        self.ensure_configured()
        self.recorded_histories.append([(m.role, m.content) for m in messages])
        if self.fail_with is not None:
            raise self.fail_with
        for chunk in self.chunks:
            yield chunk


def _parse_sse_frames(raw_text: str) -> list[dict]:
    frames = []
    for block in raw_text.strip().split("\n\n"):
        if not block.strip():
            continue
        data_lines = [
            line[5:].lstrip()
            for line in block.splitlines()
            if line.startswith("data:")
        ]
        if data_lines:
            frames.append(json.loads("\n".join(data_lines)))
    return frames


@pytest.fixture()
def anyio_backend():
    return "asyncio"


@pytest.fixture()
async def test_env(tmp_path: Path):
    """Provide an isolated SQLite test database and async ASGI test client."""
    db_file = tmp_path / "test_snappy.db"
    engine = create_db_engine(f"sqlite:///{db_file.as_posix()}")
    Base.metadata.create_all(bind=engine)
    TestingSessionLocal = sessionmaker(
        autocommit=False,
        autoflush=False,
        bind=engine,
        expire_on_commit=False,
    )

    configured_settings = Settings(
        gemini_api_key="test-key-value",
        gemini_model="gemini-3.5-flash-lite",
        database_url=f"sqlite:///{db_file.as_posix()}",
    )
    fake_gemini = FakeGeminiService(settings=configured_settings)

    def override_get_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_session_factory] = lambda: TestingSessionLocal
    app.dependency_overrides[get_gemini_service] = lambda: fake_gemini

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
    ) as client:
        yield client, TestingSessionLocal, fake_gemini

    app.dependency_overrides.clear()
    engine.dispose()


@pytest.mark.anyio
async def test_home_page_and_health(test_env):
    client, _, _ = test_env

    home_resp = await client.get("/")
    assert home_resp.status_code == 200
    assert "Snappy" in home_resp.text
    assert "/static/js/app.js" in home_resp.text

    health_resp = await client.get("/api/health")
    assert health_resp.status_code == 200
    data = health_resp.json()
    assert data["status"] == "ok"
    assert data["app"] == "Snappy"


@pytest.mark.anyio
async def test_chat_crud_and_cascade_delete(test_env):
    client, session_factory, _ = test_env

    # Create chat
    create_resp = await client.post("/api/chats", json={})
    assert create_resp.status_code == 201
    chat = create_resp.json()
    chat_id = chat["id"]
    assert chat["title"] == "New Chat"
    assert chat["message_count"] == 0

    # List chats
    list_resp = await client.get("/api/chats")
    assert list_resp.status_code == 200
    assert [c["id"] for c in list_resp.json()] == [chat_id]

    # Rename chat
    patch_resp = await client.patch(
        f"/api/chats/{chat_id}",
        json={"title": "Python Learning"},
    )
    assert patch_resp.status_code == 200
    assert patch_resp.json()["title"] == "Python Learning"

    # Send a message so DB has rows in messages table
    msg_resp = await client.post(
        f"/api/chats/{chat_id}/messages",
        json={"content": "Hello Snappy!"},
    )
    assert msg_resp.status_code == 200
    events = _parse_sse_frames(msg_resp.text)
    assert [e["type"] for e in events] == ["start", "chunk", "chunk", "chunk", "done"]

    # Fetch chat detail
    detail_resp = await client.get(f"/api/chats/{chat_id}")
    assert detail_resp.status_code == 200
    messages = detail_resp.json()["messages"]
    assert len(messages) == 2
    assert messages[0]["role"] == "user"
    assert messages[0]["content"] == "Hello Snappy!"
    assert messages[1]["role"] == "assistant"
    assert messages[1]["content"] == "Step 1: Hello! I am Snappy."

    # Delete chat and verify cascade deleted messages from SQLite
    del_resp = await client.delete(f"/api/chats/{chat_id}")
    assert del_resp.status_code == 200
    assert del_resp.json()["deleted"] is True

    assert (await client.get(f"/api/chats/{chat_id}")).status_code == 404
    with session_factory() as db:
        remaining = db.scalars(select(Message).where(Message.chat_id == chat_id)).all()
        assert remaining == []


@pytest.mark.anyio
async def test_conversation_memory_forwards_full_history_and_derives_title(test_env):
    client, _, fake_gemini = test_env

    chat_id = (await client.post("/api/chats", json={})).json()["id"]

    # First turn (also auto-derives title from "New Chat")
    r1 = await client.post(
        f"/api/chats/{chat_id}/messages",
        json={"content": "Naa peru Arjun, explain FastAPI step by step"},
    )
    assert r1.status_code == 200
    done1 = _parse_sse_frames(r1.text)[-1]
    assert done1["chat"]["title"] != "New Chat"
    assert "Arjun" in done1["chat"]["title"]

    # Second turn: verify prior user + assistant turns are sent to Gemini
    r2 = await client.post(
        f"/api/chats/{chat_id}/messages",
        json={"content": "Naa peru enti?"},
    )
    assert r2.status_code == 200

    assert len(fake_gemini.recorded_histories) == 2
    second_turn_history = fake_gemini.recorded_histories[1]
    assert second_turn_history == [
        ("user", "Naa peru Arjun, explain FastAPI step by step"),
        ("assistant", "Step 1: Hello! I am Snappy."),
        ("user", "Naa peru enti?"),
    ]


@pytest.mark.anyio
async def test_missing_api_key_returns_clear_error(test_env):
    client, _, _ = test_env

    unconfigured = FakeGeminiService(
        settings=Settings(gemini_api_key="your_gemini_api_key_here")
    )
    app.dependency_overrides[get_gemini_service] = lambda: unconfigured

    chat_id = (await client.post("/api/chats", json={})).json()["id"]
    resp = await client.post(f"/api/chats/{chat_id}/messages", json={"content": "Hi"})
    assert resp.status_code == 503
    assert "GEMINI_API_KEY" in resp.json()["detail"]


@pytest.mark.anyio
async def test_stream_error_and_regenerate_recovery(test_env):
    client, _, _ = test_env
    cfg = Settings(gemini_api_key="test-key-value")

    failing_service = FakeGeminiService(
        settings=cfg,
        fail_with=GeminiServiceError(
            "Rate limit reached.",
            code=429,
            retryable=True,
            status_code=429,
        ),
    )
    app.dependency_overrides[get_gemini_service] = lambda: failing_service

    chat_id = (await client.post("/api/chats", json={})).json()["id"]
    err_resp = await client.post(
        f"/api/chats/{chat_id}/messages",
        json={"content": "Machan, Python loops sollunga"},
    )
    assert err_resp.status_code == 200
    events = _parse_sse_frames(err_resp.text)
    assert events[-1]["type"] == "error"
    assert events[-1]["retryable"] is True
    assert "Rate limit" in events[-1]["error"]

    # Now recover using /regenerate without duplicating the user message
    working_service = FakeGeminiService(settings=cfg, chunks=["Sure! Step 1..."])
    app.dependency_overrides[get_gemini_service] = lambda: working_service

    regen_resp = await client.post(f"/api/chats/{chat_id}/regenerate")
    assert regen_resp.status_code == 200
    regen_events = _parse_sse_frames(regen_resp.text)
    assert regen_events[-1]["type"] == "done"

    messages = (await client.get(f"/api/chats/{chat_id}")).json()["messages"]
    assert [(m["role"], m["content"]) for m in messages] == [
        ("user", "Machan, Python loops sollunga"),
        ("assistant", "Sure! Step 1..."),
    ]


@pytest.mark.anyio
async def test_blank_message_rejected(test_env):
    client, _, _ = test_env
    chat_id = (await client.post("/api/chats", json={})).json()["id"]
    resp = await client.post(
        f"/api/chats/{chat_id}/messages",
        json={"content": "   \n  "},
    )
    assert resp.status_code == 422


def test_build_gemini_contents_and_system_prompt():
    assert "Snappy" in SNAPPY_SYSTEM_PROMPT
    assert "Telugu" in SNAPPY_SYSTEM_PROMPT
    assert "Tanglish" in SNAPPY_SYSTEM_PROMPT
    assert "step by step" in SNAPPY_SYSTEM_PROMPT.lower()

    msgs = [
        Message(chat_id="c1", role="user", content="Hi"),
        Message(chat_id="c1", role="assistant", content="Hello!"),
        Message(chat_id="c1", role="user", content="First question"),
        Message(chat_id="c1", role="user", content="Second follow-up"),
    ]
    contents = build_gemini_contents(msgs, max_messages=10)
    assert [c.role for c in contents] == ["user", "model", "user"]
    assert len(contents[2].parts) == 2
