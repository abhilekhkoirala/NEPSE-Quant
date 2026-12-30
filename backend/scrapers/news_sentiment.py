"""One keyword scan for the tone of a headline, shared by both news scrapers.

Purely lexical, not an NLP model. Headlines are written in the present tense
("NEPSE falls", "index nosedives"), so each keyword also matches its ordinary
inflected forms.
"""

import re

# Market-specific positive signals
_POSITIVE = {
    "surge","rally","gain","profit","dividend","bonus","growth","record",
    "bullish","rise","soar","increase","expand","upgrade","buyback",
    "strong","beat","recover","ipo","fpo","listing","allotment","approved",
    "ease","surplus","inflow","remittance","stable",
    "reform","invest","development","infrastructure","export","climb","jump","advance","highest",
}
# Market-specific negative signals, including NRB and political terms
_NEGATIVE = {
    "fall","drop","loss","decline","bearish","crash","default","suspend",
    "halt","delist","probe","fraud","risk","penalty","fine","miss","warn",
    "debt","violation","action","tighten","hike","inflation","deficit",
    "instability","crisis","protest","strike","ban","restrict","shortage",
    "sanction","corruption","scandal","arrest","raid","seized","laundering",
    "collapse","dissolved","deadlock","dispute",
    "flood","earthquake","disaster","outage","smuggling",
    "lose","slip","slide","plunge","tumble","sink","shed","nosedive","plummet",
    "slump","dip","lowest",
}
_IRREGULAR = {
    "fell": "fall", "fallen": "fall", "lost": "lose", "losing": "lose",
    "slid": "slide", "sank": "sink", "sunk": "sink",
    "rose": "rise", "risen": "rise", "grew": "growth", "grows": "growth",
}


def _forms(word: str) -> set:
    forms = {word, word + "s", word + "es", word + "ed", word + "ing", word + word[-1] + "ed", word + word[-1] + "ing"}
    if word.endswith("e"):
        forms |= {word + "d", word[:-1] + "ing"}
    if word.endswith("y"):
        forms |= {word[:-1] + "ies", word[:-1] + "ied"}
    return forms


_BASE = {form: word for word in _POSITIVE | _NEGATIVE for form in _forms(word)}
_BASE.update(_IRREGULAR)


def sentiment_hint(text: str) -> str:
    words = {_BASE.get(w) for w in re.findall(r"[a-z]+", text.lower())}
    score = len(words & _POSITIVE) - len(words & _NEGATIVE)
    return "positive" if score > 0 else "negative" if score < 0 else "neutral"
