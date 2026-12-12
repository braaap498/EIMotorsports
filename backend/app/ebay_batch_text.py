"""
Title and description text for the batch eBay drafts (see ebay_batch.py). No database and no app imports, so it can be tested alone.

Title: one title per machine (make + model) of a product, built from a "base" the person types for that product, or from the
product's own title. The base is wrapped as   {base} Fits {make} {model} {years}   unless it holds one of the tokens
{make} {model} {compact} {years}, in which case it is used as the whole title. It is always cut to eBay's 80 characters:
the years go from a list to a range, then the word "Fits" is left out, then the words of the base are shortened from the end; the years are only dropped when even one word and the range do not fit. "Fits" and the machine are never cut. No compact model ("ZR580" for "ZR 580") is
added to the end on its own, so every title ends the same way; it is only used where a base holds the {compact} token.

Description: the product's description with the machine line ("Fits:" or "Fitment:") replaced by this machine's line.
"""
import re

TOKENS = ("{make}", "{model}", "{compact}", "{years}")


def year_runs(years) -> list[tuple[int, int]]:
    ys = sorted({int(y) for y in years})
    runs: list[list[int]] = []
    for y in ys:
        if runs and y == runs[-1][1] + 1:
            runs[-1][1] = y
        else:
            runs.append([y, y])
    return [(a, b) for a, b in runs]


def years_line(years) -> str:
    """For the description: 1996-1998 or 1996-1998, 2001."""
    return ", ".join(str(a) if a == b else f"{a}-{b}" for a, b in year_runs(years))


def year_variants(years) -> list[str]:
    """Longest first: every year (up to four), then ranges, then nothing."""
    ys = sorted({int(y) for y in years})
    out: list[str] = []
    if 0 < len(ys) <= 4:
        out.append(" ".join(str(y) for y in ys))
    ranged = " ".join(str(a) if a == b else f"{a}-{b}" for a, b in year_runs(ys))
    if ranged and ranged not in out:
        out.append(ranged)
    out.append("")
    return out


def _render(tmpl: str, make: str, model: str, compact: str, years: str) -> str:
    t = tmpl.replace("{make}", make).replace("{model}", model).replace("{compact}", compact).replace("{years}", years)
    return " ".join(t.split())


def _drop_text(base: str, remove: list[str]) -> str:
    for r in remove:
        r = (r or "").strip()
        if len(r) >= 3:
            base = re.sub(re.escape(r), " ", base, flags=re.I)
    return " ".join(base.split())


def build_title(make: str, model: str, years, base: str, remove=(), limit: int = 80) -> tuple[str, list[str]]:
    """The title for one machine, and notes about anything that had to be left out.

    The base may hold alternatives split by | (longest wording first, e.g. "... Full Assembly | ... Assembly | ... Assy"). The years are
    kept in preference to the longest wording: each alternative is tried with the years before any is tried without them."""
    make, model = " ".join(str(make).split()), " ".join(str(model).split())
    alts = [" ".join(_drop_text(x, list(remove)).split()) for x in (base or "").split("|")]
    alts = [x for x in alts if x] or [""]
    compact = model.replace(" ", "") if " " in model and model.replace(" ", "").lower() != model.lower() else ""
    vs = year_variants(years)
    with_years = [v for v in vs if v] or [""]
    # 1. the years are never dropped to keep a longer wording: every year, then a range, with each wording (longest first).
    #    The word "Fits" goes before any wording is shortened: it is the first thing left out when a title is too long.
    for yv in with_years:
        for alt in alts:
            templated = any(t in alt for t in TOKENS)
            for fits in ([True] if templated else [True, False]):
                tmpl = alt if templated else alt + (" Fits" if fits else "") + " {make} {model} {years}"
                for comp in ([compact, ""] if compact else [""]):
                    t = _render(tmpl, make, model, comp, yv)
                    if 0 < len(t) <= limit:
                        return t, ([] if fits else ["The word Fits was left out to fit 80 characters."])
    # 2. still too long: shorten the words from the end (the range of years stays), "Fits" kept if it fits at that length
    if not any(t in alts[-1] for t in TOKENS):
        words = alts[-1].split()
        while len(words) > 1:
            words.pop()
            w = " ".join(words).rstrip(" -,/")
            for fits in (True, False):
                t = _render(w + (" Fits" if fits else "") + " {make} {model} {years}", make, model, "", with_years[-1])
                if len(t) <= limit:
                    return t, ["The part words were shortened to fit 80 characters."] + ([] if fits else ["The word Fits was left out."])
    # 3. last resort, even one word and the range do not fit: the years go
    for alt in alts:
        templated = any(t in alt for t in TOKENS)
        t = _render(alt if templated else alt + " Fits {make} {model}", make, model, "", "")
        if 0 < len(t) <= limit:
            return t, ["The years did not fit in the title."] if list(years) else []
    t = _render(alts[-1] if any(x in alts[-1] for x in TOKENS) else alts[-1] + " Fits {make} {model}", make, model, "", "")
    cut = t[:limit]
    cut = (cut.rsplit(" ", 1)[0] if " " in cut[limit // 2:] else cut).rstrip(" -,/")
    return cut, ["The title was cut to 80 characters."]


# "Fits:" / "Fitment:" line. Two shapes exist in the products:  <b>Fits: 1993-2006 Arctic Cat ZR440,...</b>   and   <b>Fitment:</b> 1996-1998 Polaris ...
_FIT = re.compile(r"(?is)(<b>\s*(?:fits|fitment)\s*:\s*)(.*?)(</b>)(\s*)([^<]*)")
_FIT_PLAIN = re.compile(r"(?im)^(\s*(?:fits|fitment)\s*:\s*)(.+)$")


def swap_fit_line(html: str, line: str) -> tuple[str, bool]:
    """The description with the text after the Fits / Fitment label replaced by `line`. False when no such line was found."""
    html = html or ""

    def sub(m: "re.Match[str]") -> str:
        if m.group(2).strip():                       # text inside the bold tag
            return f"{m.group(1)}{line}{m.group(3)}{m.group(4)}{m.group(5)}"
        return f"{m.group(1)}{m.group(3)}{m.group(4) or ' '}{line}"   # text after the closing bold tag
    new, n = _FIT.subn(sub, html, count=1)
    if n:
        return new, True
    new, n = _FIT_PLAIN.subn(lambda m: f"{m.group(1)}{line}", html, count=1)
    return new, bool(n)


def add_fit_line(html: str, line: str) -> str:
    """No Fits line in the description: add one after the first block."""
    block = f"<div><b>Fits:</b> {line}</div>"
    i = (html or "").find("</ul>")
    if i >= 0:
        j = i + len("</ul>")
        return html[:j] + block + html[j:]
    return (html or "") + block
