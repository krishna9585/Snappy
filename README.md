# Snappy — AI Chat Assistant

Snappy is a production-quality AI chatbot built with **FastAPI**, **SQLite + SQLAlchemy**, **Google Gemini (`google-genai`)**, and a responsive dark **ChatGPT-style UI** rendered with Jinja2 templates, CSS, and vanilla JavaScript.

## Features

- **Dark ChatGPT-Inspired UI**: Responsive layout for laptops, desktops, and mobile screens with a collapsible/slide-out chat history sidebar.
- **Real-Time Streaming + Typing Effect**: Server-Sent Events (SSE) stream responses from Gemini with an adaptive grapheme-safe typing effect (preserving Telugu ligatures and emojis), animated loading indicator, stop button, and error recovery with one-click retry.
- **Persistent Chat History (SQLite + SQLAlchemy)**: Create new chats, search and reopen past conversations, and delete chats with cascading cleanup.
- **Full Conversation Memory**: Previous turns in the active chat are loaded from SQLite and sent to Gemini (`user` / `model` roles) so Snappy remembers context across messages and reloads.
- **Snappy Personality & Multilingual Support**: Friendly, encouraging, step-by-step explanations in the same language and script as the user — including **English**, **Telugu (తెలుగు)**, and **Tanglish** (plus Romanized Telugu/Tenglish).
- **Secure Configuration**: Loads `GEMINI_API_KEY` from `.env` (never hardcoded) and sanitizes rendered Markdown against XSS.

## Project Structure

```text
Snappy/
├── app/
│   ├── __init__.py
│   ├── config.py           # Environment configuration (.env)
│   ├── database.py         # SQLAlchemy engine, WAL & FK pragmas, session helpers
│   ├── gemini_service.py   # Google Gemini SDK integration & Snappy prompt
│   ├── main.py             # FastAPI routes, Jinja2 view, SSE streaming endpoints
│   ├── models.py           # SQLAlchemy Chat and Message ORM models
│   └── schemas.py          # Pydantic request/response schemas
├── static/
│   ├── css/styles.css      # Dark responsive UI styles
│   ├── js/app.js           # SSE client, typing effect, Markdown renderer, sidebar CRUD
│   └── favicon.svg
├── templates/
│   └── index.html          # Main chat interface template
├── tests/
│   ├── __init__.py
│   └── test_api.py         # Automated backend & streaming tests
├── .env.example
├── .gitignore
├── requirements.txt
└── README.md
```

## Setup & Exact Run Commands

### 1. Create and activate a virtual environment

**Windows (PowerShell):**
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
```

**Windows (Command Prompt):**
```cmd
python -m venv .venv
.venv\Scripts\activate.bat
```

**macOS / Linux:**
```bash
python3 -m venv .venv
source .venv/bin/activate
```

### 2. Install dependencies

```bash
pip install -r requirements.txt
```

### 3. Configure your `.env` file

Copy `.env.example` to `.env` and add your Google Gemini API key (from [Google AI Studio](https://aistudio.google.com/apikey)):

**Windows (PowerShell):**
```powershell
Copy-Item .env.example .env
```

**macOS / Linux:**
```bash
cp .env.example .env
```

Open `.env` and replace `your_gemini_api_key_here` with your actual key:

```env
GEMINI_API_KEY=your_actual_gemini_api_key
GEMINI_MODEL=gemini-3.5-flash-lite
DATABASE_URL=sqlite:///./snappy.db
APP_HOST=127.0.0.1
APP_PORT=8000
```

### 4. Run Snappy Locally

```bash
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

Or using `PORT` from the environment (default `8000`, host `0.0.0.0`):

```bash
python -m app.main
```

Then open your browser at:

```text
http://127.0.0.1:8000
```

## Deploying to Render

This repository includes a ready-to-use `render.yaml` Blueprint.

### Option A: Deploy via `render.yaml` (Blueprint)
1. Push this project to a GitHub repository (`.env` and `snappy.db` are ignored via `.gitignore`).
2. In the [Render Dashboard](https://dashboard.render.com/), click **New +** → **Blueprint** and connect your GitHub repo.
3. Render will detect `render.yaml` automatically (`pip install -r requirements.txt` and `uvicorn app.main:app --host 0.0.0.0 --port $PORT`).
4. When prompted for `GEMINI_API_KEY` (`sync: false`), paste your Google Gemini API key and click **Apply**.

### Option B: Manual Web Service on Render
- **Runtime**: Python 3
- **Build Command**: `pip install -r requirements.txt`
- **Start Command**: `uvicorn app.main:app --host 0.0.0.0 --port $PORT`
- **Environment Variable**: `GEMINI_API_KEY` = your Google Gemini API key

> **Note:** On Render's free tier, local SQLite (`snappy.db`) is stored on ephemeral disk and resets when the instance restarts or redeploys. Attach a Render Persistent Disk or point `DATABASE_URL` to a managed database for permanent storage across deploys.

## Running Automated Tests

```bash
pip install pytest
pytest -v
```

## API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Serves the Snappy chat UI |
| `GET` | `/api/health` | Returns app status and Gemini key configuration state |
| `GET` | `/api/chats` | Lists saved chats ordered by most recently updated |
| `POST` | `/api/chats` | Creates a new chat |
| `GET` | `/api/chats/{chat_id}` | Fetches a chat and all saved messages |
| `PATCH` | `/api/chats/{chat_id}` | Renames a chat |
| `DELETE` | `/api/chats/{chat_id}` | Deletes a chat and cascades to its messages |
| `POST` | `/api/chats/{chat_id}/messages` | Saves user message, sends history to Gemini, and streams SSE reply |
| `POST` | `/api/chats/{chat_id}/regenerate` | Retries or regenerates the last assistant reply via SSE |
