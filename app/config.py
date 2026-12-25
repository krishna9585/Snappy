"""Application configuration loaded from environment variables and .env."""

from functools import lru_cache
import os
from pathlib import Path

from dotenv import load_dotenv
from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings, SettingsConfigDict

BASE_DIR = Path(__file__).resolve().parent.parent
ENV_FILE = BASE_DIR / ".env"

# Load .env once into os.environ without overriding explicitly set environment variables.
load_dotenv(dotenv_path=ENV_FILE, override=False)

_PLACEHOLDER_KEYS = {
    "",
    "your_gemini_api_key_here",
    "your-api-key-here",
    "replace_with_your_gemini_api_key",
}


def _default_database_url() -> str:
    return f"sqlite:///{(BASE_DIR / 'snappy.db').as_posix()}"


class Settings(BaseSettings):
    """Typed runtime settings for Snappy."""

    model_config = SettingsConfigDict(
        env_file=str(ENV_FILE),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "Snappy"
    gemini_api_key: str = Field(default="")
    gemini_model: str = Field(default="gemini-3.5-flash-lite")
    database_url: str = Field(default_factory=_default_database_url)
    app_host: str = Field(
        default="0.0.0.0",
        validation_alias=AliasChoices("HOST", "APP_HOST"),
    )
    app_port: int = Field(
        default=8000,
        validation_alias=AliasChoices("PORT", "APP_PORT"),
    )
    max_history_messages: int = Field(default=100, ge=0)
    temperature: float = Field(default=0.7, ge=0.0, le=2.0)

    @property
    def is_gemini_configured(self) -> bool:
        """Return True when a non-placeholder GEMINI_API_KEY is present."""
        key = (self.gemini_api_key or os.getenv("GEMINI_API_KEY", "")).strip()
        return key.lower() not in _PLACEHOLDER_KEYS

    @property
    def resolved_gemini_api_key(self) -> str:
        """Return the trimmed GEMINI_API_KEY from settings or environment."""
        return (self.gemini_api_key or os.getenv("GEMINI_API_KEY", "")).strip()


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached application settings."""
    return Settings()
