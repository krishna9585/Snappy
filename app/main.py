"""FastAPI entrypoint and API endpoints for the Snappy AI chatbot."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
import json
import logging
import re

from fastapi import Depends, FastAPI, HTTPException, Request, status
from fastapi.responses import HTMLResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload, sessionmaker

from app.config import BASE_DIR, Settings, get_settings
from app.database import SessionLocal, get_db, init_db
from app.gemini_service import GeminiService, GeminiServiceError
from app.models import Chat, Message, utc_now
from app.schemas import (
    ChatCreate,
    ChatDetailOut,
    ChatSummaryOut,
    ChatUpdate,
    MessageOut,
    RegenerateRequest,
    SendMessageRequest,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)


def get_session_factory() -> sessionmaker[Session]:
    """Dependency returning the SQLAlchemy sessionmaker for streaming persistence."""
    return SessionLocal


def get_gemini_service(
    settings: Settings = Depends(get_settings),
) -> GeminiService:
    """Dependency constructing the Gemini service for the current settings."""
    return GeminiService(settings=settings)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Initialize SQLite tables on application startup."""
    init_db()
    yield


app = FastAPI(
    title="Snappy AI Chatbot",
    version="1.0.0",
    lifespan=lifespan,
)

app.mount(
    "/static",
    StaticFiles(directory=str(BASE_DIR / "static")),
    name="static",
)
templates = Jinja2Templates(directory=str(BASE_DIR / "templates"))


def derive_chat_title(text: str, max_length: int = 48) -> str:
    """Generate a concise sidebar title from the user's opening message."""
    collapsed = " ".join(text.split())
    cleaned = re.sub(r"^[#>*`\-\s]+", "", collapsed).strip()
    candidate = cleaned or collapsed or "New Chat"
    if len(candidate) <= max_length:
        return candidate
    truncated = candidate[:max_length].rsplit(" ", 1)[0].strip()
    if len(truncated) < 12:
        truncated = candidate[: max_length - 3].strip()
    return f"{truncated}..."


def _sse_event(payload: dict) -> str:
    """Format a JSON dictionary as a Server-Sent Events frame."""
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _serialize_chat_summary(chat: Chat, message_count: int) -> dict:
    return ChatSummaryOut(
        id=chat.id,
        title=chat.title,
        created_at=chat.created_at,
        updated_at=chat.updated_at,
        message_count=message_count,
    ).model_dump(mode="json")


def _serialize_message(message: Message) -> dict:
    return MessageOut.model_validate(message).model_dump(mode="json")


def _get_chat_or_404(db: Session, chat_id: str, *, with_messages: bool = False) -> Chat:
    stmt = select(Chat).where(Chat.id == chat_id)
    if with_messages:
        stmt = stmt.options(selectinload(Chat.messages))
    chat = db.scalar(stmt)
    if chat is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Chat not found.",
        )
    return chat


def _count_chat_messages(db: Session, chat_id: str) -> int:
    count = db.scalar(
        select(func.count(Message.id)).where(Message.chat_id == chat_id)
    )
    return int(count or 0)


def _stream_assistant_reply(
    *,
    request: Request,
    chat_id: str,
    chat_summary: dict,
    history_messages: list[Message],
    gemini_service: GeminiService,
    session_factory: sessionmaker[Session],
    user_message_payload: dict | None = None,
    user_name: str | None = None,
) -> StreamingResponse:
    """Create a StreamingResponse that streams Gemini chunks and saves the reply."""

    async def event_generator() -> AsyncIterator[str]:
        start_event: dict = {
            "type": "start",
            "chat": chat_summary,
        }
        if user_message_payload is not None:
            start_event["user_message"] = user_message_payload
        yield _sse_event(start_event)

        collected_chunks: list[str] = []
        completed = False

        try:
            async for chunk_text in gemini_service.stream_response(
                history_messages,
                user_name=user_name,
            ):
                if await request.is_disconnected():
                    logger.info("Client disconnected mid-stream for chat %s", chat_id)
                    break
                collected_chunks.append(chunk_text)
                yield _sse_event({"type": "chunk", "text": chunk_text})
            else:
                completed = True

        except asyncio.CancelledError:
            logger.info("Stream cancelled for chat %s", chat_id)
            return
        except GeminiServiceError as exc:
            yield _sse_event(
                {
                    "type": "error",
                    "error": exc.message,
                    "code": exc.code,
                    "retryable": exc.retryable,
                }
            )
            return
        except Exception:
            logger.exception("Unhandled error in SSE generator for chat %s", chat_id)
            yield _sse_event(
                {
                    "type": "error",
                    "error": "An unexpected error occurred while generating a response. Please try again.",
                    "retryable": True,
                }
            )
            return

        if not completed:
            return

        full_reply = "".join(collected_chunks)
        with session_factory() as stream_db:
            db_chat = stream_db.scalar(select(Chat).where(Chat.id == chat_id))
            if db_chat is None:
                yield _sse_event(
                    {
                        "type": "error",
                        "error": "This chat was deleted before the response finished.",
                        "retryable": False,
                    }
                )
                return

            assistant_msg = Message(
                chat_id=chat_id,
                role="assistant",
                content=full_reply,
            )
            db_chat.updated_at = utc_now()
            stream_db.add(assistant_msg)
            stream_db.commit()
            stream_db.refresh(assistant_msg)
            stream_db.refresh(db_chat)

            msg_count = _count_chat_messages(stream_db, chat_id)
            updated_chat_summary = _serialize_chat_summary(db_chat, msg_count)
            assistant_payload = _serialize_message(assistant_msg)

        yield _sse_event(
            {
                "type": "done",
                "chat": updated_chat_summary,
                "assistant_message": assistant_payload,
            }
        )

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/", response_class=HTMLResponse)
async def home(
    request: Request,
    settings: Settings = Depends(get_settings),
) -> HTMLResponse:
    """Serve the main Snappy web application."""
    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={
            "app_name": settings.app_name,
            "gemini_model": settings.gemini_model,
            "gemini_configured": settings.is_gemini_configured,
        },
    )


@app.get("/api/health")
def health_check(settings: Settings = Depends(get_settings)) -> dict:
    """Return service health and Gemini configuration status."""
    return {
        "status": "ok",
        "app": settings.app_name,
        "model": settings.gemini_model,
        "gemini_configured": settings.is_gemini_configured,
    }


@app.get("/api/chats", response_model=list[ChatSummaryOut])
def list_chats(db: Session = Depends(get_db)) -> list[ChatSummaryOut]:
    """List all saved chats ordered by most recently updated."""
    stmt = (
        select(
            Chat,
            func.count(Message.id).label("message_count"),
        )
        .outerjoin(Message, Message.chat_id == Chat.id)
        .group_by(Chat.id)
        .order_by(Chat.updated_at.desc(), Chat.created_at.desc())
    )
    rows = db.execute(stmt).all()
    return [
        ChatSummaryOut(
            id=chat.id,
            title=chat.title,
            created_at=chat.created_at,
            updated_at=chat.updated_at,
            message_count=int(message_count or 0),
        )
        for chat, message_count in rows
    ]


@app.post(
    "/api/chats",
    response_model=ChatSummaryOut,
    status_code=status.HTTP_201_CREATED,
)
def create_chat(
    payload: ChatCreate | None = None,
    db: Session = Depends(get_db),
) -> ChatSummaryOut:
    """Create and persist a new empty chat."""
    title = payload.title if payload and payload.title else "New Chat"
    chat = Chat(title=title)
    db.add(chat)
    db.commit()
    db.refresh(chat)
    return ChatSummaryOut(
        id=chat.id,
        title=chat.title,
        created_at=chat.created_at,
        updated_at=chat.updated_at,
        message_count=0,
    )


@app.get("/api/chats/{chat_id}", response_model=ChatDetailOut)
def get_chat(chat_id: str, db: Session = Depends(get_db)) -> ChatDetailOut:
    """Fetch a single chat and all of its messages in chronological order."""
    chat = _get_chat_or_404(db, chat_id, with_messages=True)
    return ChatDetailOut.model_validate(chat)


@app.patch("/api/chats/{chat_id}", response_model=ChatSummaryOut)
def rename_chat(
    chat_id: str,
    payload: ChatUpdate,
    db: Session = Depends(get_db),
) -> ChatSummaryOut:
    """Rename an existing chat."""
    chat = _get_chat_or_404(db, chat_id)
    chat.title = payload.title
    chat.updated_at = utc_now()
    db.commit()
    db.refresh(chat)
    return ChatSummaryOut(
        id=chat.id,
        title=chat.title,
        created_at=chat.created_at,
        updated_at=chat.updated_at,
        message_count=_count_chat_messages(db, chat_id),
    )


@app.delete("/api/chats/{chat_id}")
def delete_chat(chat_id: str, db: Session = Depends(get_db)) -> dict:
    """Delete a chat and all of its persisted messages."""
    chat = _get_chat_or_404(db, chat_id)
    db.delete(chat)
    db.commit()
    return {"deleted": True, "id": chat_id}


@app.post("/api/chats/{chat_id}/messages")
async def send_message(
    chat_id: str,
    payload: SendMessageRequest,
    request: Request,
    db: Session = Depends(get_db),
    gemini_service: GeminiService = Depends(get_gemini_service),
    session_factory: sessionmaker[Session] = Depends(get_session_factory),
) -> StreamingResponse:
    """Save a user message, send full history to Gemini, and stream Snappy's reply."""
    chat = _get_chat_or_404(db, chat_id)

    try:
        gemini_service.ensure_configured()
    except GeminiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc

    existing_count = _count_chat_messages(db, chat_id)
    if existing_count == 0 and chat.title == "New Chat":
        title_source = payload.content or "Image analysis"
        chat.title = derive_chat_title(title_source)

    user_msg = Message(
        chat_id=chat_id,
        role="user",
        content=payload.content,
        image_data=payload.image_data,
    )
    chat.updated_at = utc_now()
    db.add(user_msg)
    db.commit()
    db.refresh(user_msg)
    db.refresh(chat)

    history_messages = list(
        db.scalars(
            select(Message)
            .where(Message.chat_id == chat_id)
            .order_by(Message.created_at.asc(), Message.id.asc())
        ).all()
    )

    chat_summary = _serialize_chat_summary(chat, len(history_messages))
    user_payload = _serialize_message(user_msg)

    return _stream_assistant_reply(
        request=request,
        chat_id=chat_id,
        chat_summary=chat_summary,
        history_messages=history_messages,
        gemini_service=gemini_service,
        session_factory=session_factory,
        user_message_payload=user_payload,
        user_name=payload.user_name,
    )


@app.post("/api/chats/{chat_id}/regenerate")
async def regenerate_last_reply(
    chat_id: str,
    request: Request,
    payload: RegenerateRequest | None = None,
    db: Session = Depends(get_db),
    gemini_service: GeminiService = Depends(get_gemini_service),
    session_factory: sessionmaker[Session] = Depends(get_session_factory),
) -> StreamingResponse:
    """Retry or regenerate Snappy's response for the latest user turn."""
    chat = _get_chat_or_404(db, chat_id)

    try:
        gemini_service.ensure_configured()
    except GeminiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc

    history_messages = list(
        db.scalars(
            select(Message)
            .where(Message.chat_id == chat_id)
            .order_by(Message.created_at.asc(), Message.id.asc())
        ).all()
    )
    if not history_messages:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="There are no messages in this chat to regenerate.",
        )

    if history_messages[-1].role == "assistant":
        last_assistant = history_messages.pop()
        db.delete(last_assistant)
        chat.updated_at = utc_now()
        db.commit()
        db.refresh(chat)

    if not any(msg.role == "user" for msg in history_messages):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No user prompt found to respond to.",
        )

    chat_summary = _serialize_chat_summary(chat, len(history_messages))

    return _stream_assistant_reply(
        request=request,
        chat_id=chat_id,
        chat_summary=chat_summary,
        history_messages=history_messages,
        gemini_service=gemini_service,
        session_factory=session_factory,
        user_name=payload.user_name if payload else None,
    )


if __name__ == "__main__":
    import uvicorn

    cfg = get_settings()
    uvicorn.run(
        "app.main:app",
        host=cfg.app_host,
        port=cfg.app_port,
        reload=True,
    )
