"""
Unified Inkling-2 OpenAI-Compatible Client
===========================================
Supports both:
  1. Local Inkling 2 Mini via Ollama (http://localhost:11434/v1) or LM Studio
     (http://localhost:1234/v1) on machines with >= 24-32 GB unified RAM/VRAM.
  2. Hosted Inkling 2 Small via Thinking Machines Tinker, NVIDIA NIM,
     Cloudflare Workers AI, or OpenRouter on any laptop with zero local GPU.

Supports text-only and native multimodal (text + base64 PDF-page images)
extraction with strict JSON parsing and clean offline fallback detection.
"""

import base64
import json
import os
import re
from typing import Any, Optional

import requests


DEFAULT_CLOUD_BASE_URL = "https://integrate.api.nvidia.com/v1"
DEFAULT_CLOUD_MODEL = "thinkingmachines/inkling-2-small"


class InklingClient:
    def __init__(
        self,
        base_url: Optional[str] = None,
        model: Optional[str] = None,
        api_key: Optional[str] = None,
        timeout: int = 90,
    ):
        self.api_key = (
            api_key
            or os.environ.get("INKLING_API_KEY")
            or os.environ.get("NVIDIA_API_KEY")
            or os.environ.get("TINKER_API_KEY")
            or ""
        ).strip()
        raw_base = (base_url or os.environ.get("INKLING_BASE_URL") or "").strip().rstrip("/")
        if not raw_base and self.api_key:
            raw_base = DEFAULT_CLOUD_BASE_URL
        self.base_url = raw_base

        raw_model = (model or os.environ.get("INKLING_MODEL") or "").strip()
        if not raw_model:
            raw_model = DEFAULT_CLOUD_MODEL if self.api_key else "inkling-2-mini"
        self.model = raw_model
        self.timeout = timeout

    def is_configured(self) -> bool:
        return bool(self.base_url)

    def is_reachable(self) -> bool:
        if not self.is_configured():
            return False
        # Cloud API hosts often restrict GET /models; trust explicit base_url + api_key
        is_local = any(h in self.base_url for h in ("localhost", "127.0.0.1", "0.0.0.0"))
        if not is_local and self.api_key:
            return True
        try:
            resp = requests.get(f"{self.base_url}/models", headers=self._headers(), timeout=4)
            if resp.status_code in (401, 403):
                print(f"  [inkling] Auth error ({resp.status_code}) reaching {self.base_url}/models — check API key.")
                return False
            return 200 <= resp.status_code < 300
        except Exception:
            return False

    def _headers(self) -> dict:
        h = {"Content-Type": "application/json"}
        if self.api_key:
            h["Authorization"] = f"Bearer {self.api_key}"
        return h

    def extract_json(
        self,
        system_prompt: str,
        user_prompt: str,
        image_paths: Optional[list] = None,
        temperature: float = 0.0,
        max_tokens: int = 1200,
    ) -> Optional[dict]:
        """Call chat/completions and parse a strict JSON object response."""
        if not self.is_configured():
            return None

        if image_paths:
            content: Any = [{"type": "text", "text": user_prompt}]
            for img_path in image_paths[:4]:
                if os.path.exists(img_path):
                    with open(img_path, "rb") as f:
                        b64 = base64.b64encode(f.read()).decode("ascii")
                    ext = os.path.splitext(img_path)[1].lower().lstrip(".") or "png"
                    mime = "jpeg" if ext in ("jpg", "jpeg") else "png"
                    content.append({
                        "type": "image_url",
                        "image_url": {"url": f"data:image/{mime};base64,{b64}"},
                    })
        else:
            content = user_prompt

        base_payload = {
            "model": self.model,
            "temperature": temperature,
            "max_tokens": max_tokens,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": content},
            ],
        }

        for use_json_mode in (True, False):
            payload = dict(base_payload)
            if use_json_mode:
                payload["response_format"] = {"type": "json_object"}
            try:
                resp = requests.post(
                    f"{self.base_url}/chat/completions",
                    headers=self._headers(),
                    json=payload,
                    timeout=self.timeout,
                )
                if use_json_mode and resp.status_code in (400, 422):
                    continue
                resp.raise_for_status()
                data = resp.json()
                raw_text = (data.get("choices") or [{}])[0].get("message", {}).get("content", "")
                return parse_json_object(raw_text)
            except Exception as e:
                if use_json_mode:
                    continue
                print(f"  [inkling] Extraction request failed ({self.model}): {e}")
                return None
        return None


def _strip_reasoning_spans(text: str) -> str:
    """Isolate the final visible answer span from Inkling-2 or <think> reasoning tags."""
    s = text.strip()
    # Inkling-2 chat template emits <|content_thinking|>...<|end_message|><|message_model|><|content_text|>ANSWER
    if "<|content_text|>" in s:
        s = s.rsplit("<|content_text|>", 1)[-1]
    else:
        s = re.sub(r"<\|content_thinking\|>.*?(?:<\|end_message\|>|$)", "", s, flags=re.DOTALL)
    # Also handle standard <think>...</think> reasoning wrappers
    s = re.sub(r"<think>.*?</think>", "", s, flags=re.DOTALL | re.IGNORECASE)
    # Strip trailing Inkling control tokens
    s = re.sub(r"<\|(?:end_message|content_model_end_sampling|message_model|end_of_text)\|>", "", s)
    return s.strip()


def parse_json_object(text: str) -> Optional[dict]:
    """Robustly parse the final JSON object from an LLM response.

    Handles Inkling-2 `<|content_thinking|>` / `<|content_text|>` spans, `<think>`
    blocks, markdown code fences, and stray `{...}` braces inside reasoning text.
    """
    if not text or not isinstance(text, str):
        return None
    cleaned = _strip_reasoning_spans(text)
    if not cleaned:
        return None

    # 1. Direct parse
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass

    # 2. Last markdown JSON fence
    fences = re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", cleaned, re.DOTALL)
    for block in reversed(fences):
        try:
            parsed = json.loads(block)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            continue

    # 3. Scan with JSONDecoder from each '{' (preferring the last valid dict so
    #    braces inside prose or reasoning before the answer cannot corrupt parsing)
    decoder = json.JSONDecoder()
    brace_positions = [m.start() for m in re.finditer(r"\{", cleaned)]
    for pos in reversed(brace_positions):
        try:
            obj, _ = decoder.raw_decode(cleaned, pos)
            if isinstance(obj, dict):
                return obj
        except Exception:
            continue
    return None
