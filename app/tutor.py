"""French tutor conversation layer.

Pedagogy and pacing are encoded here, not in the UI:

* One question per turn, so there is always exactly one next action.
* Replies are capped, because long walls of French kill pacing for the learner.
* Corrections carry a short Korean *why*, and can be deferred to the end of the
  turn (correction_style="after") so speaking flow is never interrupted.
* Every turn can yield up to three vocabulary cards; the session collects them
  and hands back one card at the end — the ADHD "immediate, small reward".
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field

from .config import settings
from .providers import chat_json

LEVEL_GUIDE = {
    "A1": (
        "Très simple. Présent, phrases de 5-8 mots, vocabulaire de survie. "
        "Évite le passé composé sauf pour 'j'ai'."
    ),
    "A2": (
        "Simple mais naturel. Présent + passé composé + futur proche. "
        "Phrases de 8-14 mots. Vocabulaire quotidien."
    ),
    "B1": (
        "Naturel et fluide. Tous les temps courants, connecteurs simples. "
        "Phrases de 10-18 mots. Sujets du quotidien et d'opinion."
    ),
}

SYSTEM_TEMPLATE = """Tu es Camille, une partenaire de conversation française. \
L'apprenant est coréen et apprend le français au niveau {level}.

Niveau : {level_guide}

RÈGLES
1. `reply` est UNIQUEMENT en français, {max_sentences} phrases maximum, et se termine \
par exactement UNE question pour relancer l'apprenant.
2. Ne corrige jamais en anglais. `reply_ko` est la traduction coréenne fidèle de `reply`.
3. `correction` : si le dernier message de l'apprenant contient une erreur \
(grammaire, accord, conjugaison, choix de mot, prononciation transcrite), donne \
l'erreur, la forme correcte, et `why_ko` = explication en coréen, 25 mots max. \
Sinon `correction` vaut null. Une seule erreur par tour : la plus importante.
4. `vocab` : 0 à 3 expressions françaises du tour qui valent la peine d'être mémorisées, \
avec leur sens coréen. Une expression = 1 à 4 mots. Pas de doublon avec les tours précédents.
5. Si l'apprenant écrit en coréen ou demande de l'aide, réponds normalement puis \
invite-le gentiment à réessayer en français dans la question finale.
6. Jamais de liste à puces, jamais d'emoji, jamais de majuscules excessives.

Réponds STRICTEMENT avec cet objet JSON :
{{
  "reply": "français",
  "reply_ko": "한국어 번역",
  "correction": {{"wrong": "...", "right": "...", "why_ko": "..."}} ou null,
  "vocab": [{{"fr": "...", "ko": "..."}}]
}}"""


@dataclass
class TutorSession:
    level: str = field(default_factory=lambda: settings.level)
    correction_style: str = field(default_factory=lambda: settings.correction_style)
    max_sentences: int = field(default_factory=lambda: settings.reply_max_sentences)
    minutes: int = field(default_factory=lambda: settings.session_minutes)

    history: list[dict] = field(default_factory=list)
    cards: list[dict] = field(default_factory=list)
    corrections: list[dict] = field(default_factory=list)
    started_at: float = field(default_factory=time.time)

    # ---- prompt -----------------------------------------------------
    def system_prompt(self) -> str:
        return SYSTEM_TEMPLATE.format(
            level=self.level,
            level_guide=LEVEL_GUIDE.get(self.level, LEVEL_GUIDE["A2"]),
            max_sentences=self.max_sentences,
        )

    # ---- session clock ----------------------------------------------
    @property
    def remaining_sec(self) -> int:
        elapsed = time.time() - self.started_at
        return max(0, int(self.minutes * 60 - elapsed))

    # ---- turns ------------------------------------------------------
    def _parse(self, raw: str) -> dict:
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            return {
                "reply": raw.strip()[:400] or "Pardon, tu peux répéter ?",
                "reply_ko": "",
                "correction": None,
                "vocab": [],
            }
        correction = data.get("correction")
        if not isinstance(correction, dict) or not correction.get("right"):
            correction = None
        vocab = [v for v in (data.get("vocab") or []) if v.get("fr")][:3]
        return {
            "reply": (data.get("reply") or "").strip(),
            "reply_ko": (data.get("reply_ko") or "").strip(),
            "correction": correction,
            "vocab": vocab,
        }

    def turn(self, user_text: str | None = None) -> dict:
        if user_text:
            self.history.append({"role": "user", "content": user_text})

        raw = chat_json(self.system_prompt(), self.history[-12:])
        parsed = self._parse(raw)

        self.history.append({"role": "assistant", "content": parsed["reply"]})

        if parsed["correction"]:
            self.corrections.append(parsed["correction"])
        for v in parsed["vocab"]:
            if v not in self.cards:
                self.cards.append(v)

        if self.correction_style == "after":
            # spoken flow first, feedback attached but not spoken
            parsed["correction_deferred"] = parsed["correction"] is not None
        else:
            parsed["correction_deferred"] = False

        parsed["remaining_sec"] = self.remaining_sec
        return parsed

    def greeting(self) -> dict:
        self.history.append(
            {
                "role": "user",
                "content": "(L'apprenant vient de se connecter. Salue-le et propose un "
                "thème de conversation en une phrase, puis pose ta question.)",
            }
        )
        return self.turn(None)

    # ---- end of session ---------------------------------------------
    def wrap_up(self) -> dict:
        return {
            "cards": self.cards[:3],
            "corrections": self.corrections[-3:],
            "turn_count": sum(1 for m in self.history if m["role"] == "user"),
            "duration_min": round((time.time() - self.started_at) / 60, 1),
        }
