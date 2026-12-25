"""Pydantic schemas for Snappy API requests and responses."""

import base64
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

MAX_IMAGE_BYTES = 5 * 1024 * 1024  # 5 MB
ALLOWED_IMAGE_PREFIXES = (
    "data:image/png;base64,",
    "data:image/jpeg;base64,",
    "data:image/jpg;base64,",
    "data:image/webp;base64,",
    "data:image/gif;base64,",
)


def _clean_non_empty_text(value: str, field_name: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{field_name} cannot be empty or whitespace.")
    return cleaned


class ChatCreate(BaseModel):
    """Payload to create a new chat."""

    title: str | None = Field(default=None, max_length=160)

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or "New Chat"


class ChatUpdate(BaseModel):
    """Payload to rename an existing chat."""

    title: str = Field(..., min_length=1, max_length=160)

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str) -> str:
        return _clean_non_empty_text(value, "Title")


class MessageOut(BaseModel):
    """Serialized message returned by the API."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    chat_id: str
    role: Literal["user", "assistant"]
    content: str
    image_data: str | None = None
    created_at: datetime


class ChatSummaryOut(BaseModel):
    """Chat summary item shown in the sidebar list."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    title: str
    created_at: datetime
    updated_at: datetime
    message_count: int = 0


class ChatDetailOut(BaseModel):
    """Full chat including ordered message history."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    title: str
    created_at: datetime
    updated_at: datetime
    messages: list[MessageOut]


class SendMessageRequest(BaseModel):
    """User message submission payload with optional image and user name."""

    content: str = Field(default="", max_length=32000)
    image_data: str | None = Field(default=None, max_length=7_500_000)
    user_name: str | None = Field(default=None, max_length=60)

    @field_validator("content")
    @classmethod
    def validate_content(cls, value: str) -> str:
        return value.strip()

    @field_validator("user_name")
    @classmethod
    def validate_user_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @field_validator("image_data")
    @classmethod
    def validate_image_data(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        cleaned = value.strip()
        if not any(cleaned.startswith(prefix) for prefix in ALLOWED_IMAGE_PREFIXES):
            raise ValueError("Unsupported image format. Please upload PNG, JPEG, WEBP, or GIF.")
        try:
            _, b64_part = cleaned.split(",", 1)
            decoded = base64.b64decode(b64_part, validate=True)
        except Exception as exc:
            raise ValueError("Invalid base64 image data.") from exc
        if len(decoded) > MAX_IMAGE_BYTES:
            raise ValueError("Image size exceeds the 5 MB limit.")
        return cleaned

    @model_validator(mode="after")
    def ensure_content_or_image(self) -> "SendMessageRequest":
        if not self.content and not self.image_data:
            raise ValueError("Message content or an image is required.")
        return self


class RegenerateRequest(BaseModel):
    """Optional payload when regenerating the latest reply."""

    user_name: str | None = Field(default=None, max_length=60)

    @field_validator("user_name")
    @classmethod
    def validate_user_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None
