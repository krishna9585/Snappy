"""Google Gemini API service for Snappy with conversation memory and streaming."""

import asyncio
import base64
from collections.abc import AsyncIterator, Sequence
import logging

from google import genai
from google.genai import errors as genai_errors
from google.genai import types
import httpx

from app.config import Settings
from app.models import Message

logger = logging.getLogger(__name__)

SNAPPY_SYSTEM_PROMPT = """You are Snappy, a friendly, warm, upbeat, and highly capable AI assistant.

Personality & Teaching Style:
- Be welcoming, patient, and encouraging in tone without being overly verbose.
- Explain concepts and solutions clearly and step by step using numbered steps, bullet points, or short code blocks whenever helpful.
- Ensure every answer is practical, accurate, and easy to follow. If you are uncertain about something, say so honestly instead of guessing.
- Use clean Markdown formatting (headings, bold highlights, numbered lists, and fenced code blocks with language identifiers).

Language & Script Matching (CRITICAL):
- Always detect and reply in the exact same language and script as the user's latest message, unless the user explicitly asks you to translate or switch languages:
  1. English -> Reply in natural, clear English.
  2. Telugu script (తెలుగు) -> Reply in natural, friendly Telugu script (తెలుగు).
  3. Tanglish (Tamil mixed with English written in Latin/Roman script, e.g., "idhu eppadi work aagudhu?", "naan coding learn pannanum", "machan sollu") -> Reply in friendly, warm Tanglish like a close friend, keeping explanations simple and step by step.
  4. Romanized Telugu / Tenglish (Telugu mixed with English written in Latin/Roman script, e.g., "idi ela work avtundi?", "cheppu bro", "Python ela nerchukovali?") -> Reply in friendly, warm Romanized Telugu / Tenglish like a close friend, simple and step by step.
  5. Any other language or script (e.g., Hindi, Hinglish, Tamil script, Spanish) -> Reply in that same language and script naturally.
- Remember facts, names, preferences, and context shared earlier in the conversation history."""


class GeminiServiceError(Exception):
    """Domain error wrapping Gemini configuration, API, and transport failures."""

    def __init__(
        self,
        message: str,
        *,
        code: int | None = None,
        retryable: bool = True,
        status_code: int = 502,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.retryable = retryable
        self.status_code = status_code


def build_gemini_contents(
    messages: Sequence[Message],
    max_messages: int = 100,
) -> list[types.Content]:
    """Convert stored conversation messages into Gemini Content turns.

    Guarantees chronological ordering, respects the sliding context limit, starts
    on a user turn when trimmed, and merges consecutive same-role entries so the
    Gemini API receives a valid alternating turn sequence.
    """
    if not messages:
        return []

    ordered = list(messages)
    if max_messages > 0 and len(ordered) > max_messages:
        ordered = ordered[-max_messages:]
        first_user_idx = next(
            (idx for idx, msg in enumerate(ordered) if msg.role == "user"),
            0,
        )
        ordered = ordered[first_user_idx:]

    contents: list[types.Content] = []
    for msg in ordered:
        gemini_role = "model" if msg.role == "assistant" else "user"
        msg_parts: list[types.Part] = []

        image_data = getattr(msg, "image_data", None)
        if image_data and "," in image_data:
            try:
                header, b64_payload = image_data.split(",", 1)
                mime_type = header.split(";")[0].replace("data:", "") or "image/png"
                raw_bytes = base64.b64decode(b64_payload)
                msg_parts.append(types.Part.from_bytes(data=raw_bytes, mime_type=mime_type))
            except Exception:
                logger.warning("Skipping malformed image payload on message %s", getattr(msg, "id", "?"))

        text_body = msg.content or ("Please describe or help with this image." if msg_parts else "")
        if text_body:
            msg_parts.append(types.Part.from_text(text=text_body))

        if not msg_parts:
            continue

        if contents and contents[-1].role == gemini_role:
            contents[-1].parts.extend(msg_parts)
        else:
            contents.append(types.Content(role=gemini_role, parts=msg_parts))

    return contents


def _map_api_error(exc: genai_errors.APIError, model_name: str) -> GeminiServiceError:
    """Translate a Gemini SDK APIError into a clear, user-friendly error."""
    code = getattr(exc, "code", None)
    status = str(getattr(exc, "status", "") or "").upper()
    raw_message = str(getattr(exc, "message", "") or str(exc))

    if code in (401, 403) or "API_KEY" in raw_message.upper() or "PERMISSION" in status:
        return GeminiServiceError(
            "Your Gemini API key appears invalid or lacks access. Please verify GEMINI_API_KEY in your .env file.",
            code=code,
            retryable=False,
            status_code=401,
        )
    if code == 404 or "NOT_FOUND" in status:
        return GeminiServiceError(
            f"Gemini model '{model_name}' was not found. Please check GEMINI_MODEL in your .env file.",
            code=code,
            retryable=False,
            status_code=404,
        )
    if code == 429 or "RESOURCE_EXHAUSTED" in status:
        return GeminiServiceError(
            "Gemini API rate limit or quota was reached. Please wait a few seconds and try again.",
            code=code,
            retryable=True,
            status_code=429,
        )
    if code == 400 or "INVALID_ARGUMENT" in status:
        return GeminiServiceError(
            "Gemini could not process that request. Please try shortening or rephrasing your message.",
            code=code,
            retryable=False,
            status_code=400,
        )
    if isinstance(exc, genai_errors.ServerError) or (code is not None and code >= 500):
        return GeminiServiceError(
            "Google Gemini is experiencing a temporary server issue. Please retry in a moment.",
            code=code,
            retryable=True,
            status_code=503,
        )

    return GeminiServiceError(
        "Gemini returned an error while generating a response. Please try again.",
        code=code,
        retryable=True,
        status_code=502,
    )


class GeminiService:
    """Streams Snappy responses from the Google Gemini API."""

    def __init__(
        self,
        settings: Settings,
        client: genai.Client | None = None,
    ) -> None:
        self.settings = settings
        self._client = client
        self._client_api_key: str | None = None

    def ensure_configured(self) -> None:
        """Raise GeminiServiceError when GEMINI_API_KEY is missing or placeholder."""
        if self._client is not None:
            return
        if not self.settings.is_gemini_configured:
            raise GeminiServiceError(
                "GEMINI_API_KEY is not configured. Copy .env.example to .env, add your Google Gemini API key, and restart the server.",
                code=503,
                retryable=False,
                status_code=503,
            )

    def _get_client(self) -> genai.Client:
        """Return an initialized genai.Client using the configured API key."""
        if self._client is not None:
            return self._client

        self.ensure_configured()
        api_key = self.settings.resolved_gemini_api_key
        if self._client is None or self._client_api_key != api_key:
            self._client = genai.Client(api_key=api_key)
            self._client_api_key = api_key
        return self._client

    async def stream_response(
        self,
        messages: Sequence[Message],
        user_name: str | None = None,
    ) -> AsyncIterator[str]:
        """Stream text chunks from Gemini given the full conversation history."""
        self.ensure_configured()
        contents = build_gemini_contents(
            messages,
            max_messages=self.settings.max_history_messages,
        )
        if not contents:
            raise GeminiServiceError(
                "Cannot generate a response for an empty conversation.",
                code=400,
                retryable=False,
                status_code=400,
            )

        system_instruction = SNAPPY_SYSTEM_PROMPT
        if user_name and user_name.strip():
            safe_name = user_name.strip()
            system_instruction += (
                f"\n\nUser Profile:\n- The user's name is \"{safe_name}\". "
                "Address them naturally and warmly by their name when appropriate."
            )

        client = self._get_client()
        config = types.GenerateContentConfig(
            system_instruction=system_instruction,
            temperature=self.settings.temperature,
        )

        emitted_any = False
        try:
            response_stream = await client.aio.models.generate_content_stream(
                model=self.settings.gemini_model,
                contents=contents,
                config=config,
            )
            async for chunk in response_stream:
                text = getattr(chunk, "text", None)
                if text:
                    emitted_any = True
                    yield text

        except genai_errors.APIError as exc:
            logger.warning("Gemini APIError (code=%s, status=%s)", exc.code, exc.status)
            raise _map_api_error(exc, self.settings.gemini_model) from exc
        except (TimeoutError, asyncio.TimeoutError, httpx.HTTPError, OSError) as exc:
            logger.warning("Gemini transport error: %s", exc)
            raise GeminiServiceError(
                "Could not reach the Gemini API. Please check your internet connection and try again.",
                retryable=True,
                status_code=504,
            ) from exc
        except GeminiServiceError:
            raise
        except Exception as exc:
            logger.exception("Unexpected error during Gemini streaming")
            raise GeminiServiceError(
                "An unexpected error occurred while talking to Snappy. Please try again.",
                retryable=True,
                status_code=500,
            ) from exc

        if not emitted_any:
            raise GeminiServiceError(
                "Snappy did not receive any response text for that prompt. Please try rephrasing your question.",
                retryable=True,
                status_code=502,
            )
