"""
Title and description text for the batch eBay drafts (see ebay_batch.py). No database and no app imports, so it can be tested alone.

Title: one title per machine (make + model) of a product, built from a "base" the person types for that product, or from the
product's own title. The base is wrapped as   {base} | {make} {model} {years}   unless it holds one of the tokens
{make} {model} {compact} {years}, in which case it is used as the whole title. It is always cut to eBay's 80 characters:
the years are always shown as ranges (a year left out of the middle breaks the range), then trim words are abbreviated (Limited to Ltd, Sport to Spt; the description keeps them in full), then the words of the base are shortened from the end; the bar always stays; the years are only dropped when even one word and the range do not fit. the machine is only cut as a last resort, at the end of its name, after the base is as short as it goes and the years are gone (the note says what is missing). No compact model ("ZR580" for "ZR 580") is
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
    """Years as ranges (2005-2007); a year missing from the middle stays out of the range (2005-2006 2008). Then nothing."""
    ys = sorted({int(y) for y in years})
    out: list[str] = []
    ranged = " ".join(str(a) if a == b else f"{a}-{b}" for a, b in year_runs(ys))
    if ranged:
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


# Trim words that are shortened in the TITLE when it is too long. The description's Fits line always has them in full.
ABBREVIATIONS = {"limited": "Ltd", "sport": "Spt", "adrenaline": "Adr", "blizzard": "Blz", "highmark": "HM"}


def model_variants(model: str) -> list[tuple[str, list[tuple[str, str]]]]:
    """The model as is, then with its abbreviable words shortened one more at a time, the last word of the name first (the trim sits
    at the end: "MXZ 600 Adrenaline X" -> X is not shortened, Adrenaline is). Each entry: (model text, [(long word, short word), ...])."""
    words = model.split()
    idx = [i for i, w in enumerate(words) if w.lower() in ABBREVIATIONS]
    out: list[tuple[str, list[tuple[str, str]]]] = [(model, [])]
    done: list[int] = []
    for i in reversed(idx):
        done.append(i)
        ws = list(words)
        for j in done:
            ws[j] = ABBREVIATIONS[words[j].lower()]
        out.append((" ".join(ws), [(words[j], ABBREVIATIONS[words[j].lower()]) for j in sorted(done)]))
    return out


def _abbr_note(pairs: list[tuple[str, str]]) -> list[str]:
    if not pairs:
        return []
    return ["Shortened in the title: " + ", ".join(f"{a} to {b}" for a, b in pairs) + ". The description has it in full."]


# Shortening the BASE words of a title (the part before the bar) when the title is still too long. Order: "Snowmobile" goes first, then
# the other words from the end. These words are never dropped: the product noun ("Cover"), the tier word ("Economy", "Premium") and
# "Easy-Load" (written "Easy-Load" or "Easy Load"), which tells a Premium Easy-Load cover from a plain Premium one, so two products
# that differ only by tier or by Easy-Load never end up with the same title. The first two words (the brand) stay too.
DROP_FIRST = (r"snowmobile",)
EASY_LOAD = r"easy[- ]load"
KEEP_WORDS = {"cover", "economy", "premium", "easyload", "easy", "load"}
_EASY_WORDS = {"easyload", "easy", "load"}
# Only as a last resort, when the machine's whole name will not fit beside it (and the years are already gone), "Easy-Load" is
# dropped too (shorter_bases(..., drop_easy=True)): the whole machine name matters more than that one word.


def _tidy_base(s: str) -> str:
    s = re.sub(r"\s+[-\u2013\u2014]\s+[-\u2013\u2014]\s+", " - ", s)      # two dashes side by side
    s = re.sub(r"^[\s\-\u2013\u2014,/]+|[\s\-\u2013\u2014,/]+$", "", s)    # a dash or comma left at either end
    return " ".join(s.split())


def shorter_bases(base: str, drop_easy: bool = False):
    """The base, then each shorter wording in the order above. Yields only wordings that are shorter than the one before.
    drop_easy: also let "Easy-Load" go (right after "Snowmobile"); never used until nothing else fits."""
    cur = " ".join((base or "").split())
    yield cur
    keep = KEEP_WORDS - _EASY_WORDS if drop_easy else KEEP_WORDS
    for pat in DROP_FIRST + ((EASY_LOAD,) if drop_easy else ()):
        new = _tidy_base(re.sub(rf"\b{pat}\b", " ", cur, flags=re.I))
        if new and new != cur:
            cur = new
            yield cur
    words = cur.split()
    while True:
        # drop the last word that is not protected; a bare dash does not count as a word
        # the first two words (the brand: "40 Below") are not dropped either
        idx = next((i for i in range(len(words) - 1, 1, -1) if re.sub(r"[^\w]", "", words[i]).lower() not in keep
                    and re.sub(r"[^\w]", "", words[i])), None)
        if idx is None:
            return
        words.pop(idx)
        new = _tidy_base(" ".join(words))
        words = new.split()
        if new:
            yield new


def build_title(make: str, model: str, years, base: str, remove=(), limit: int = 80) -> tuple[str, list[str]]:
    """The title for one machine, and notes about anything that had to be left out or shortened.

    The base may hold alternatives split by | (longest wording first, e.g. "... Full Assembly | ... Assembly | ... Assy"). The years are
    kept in preference to the longest wording: each alternative is tried with the years before any is tried without them. The bar
    stays in the title; what gives instead is, in order: words such as Limited and Sport are
    abbreviated (Ltd, Spt), and only then are the words of the base shortened from the end."""
    make, model = " ".join(str(make).split()), " ".join(str(model).split())
    alts = [" ".join(_drop_text(x, list(remove)).split()) for x in (base or "").split("|")]
    alts = [x for x in alts if x] or [""]
    vs = year_variants(years)
    with_years = [v for v in vs if v] or [""]
    mvs = model_variants(model)

    def compact_of(m: str) -> str:
        return m.replace(" ", "") if " " in m and m.replace(" ", "").lower() != m.lower() else ""

    # 1. the years are never dropped to keep a longer wording: the years as ranges, each tried with the model in full and then with
    #    its trim words abbreviated, for each wording (longest first).
    for alt in alts:
        templated = any(t in alt for t in TOKENS)
        for yv in with_years:
            tmpl = alt if templated else alt + " | {make} {model} {years}"
            for mtxt, pairs in mvs:
                cp = compact_of(mtxt)
                for comp in ([cp, ""] if cp else [""]):
                    t = _render(tmpl, make, mtxt, comp, yv)
                    if 0 < len(t) <= limit:
                        return t, _abbr_note(pairs)
    # 2. still too long: shorten the base (Snowmobile first, then Easy-Load, then other words from the end, never Cover or the tier word);
    #    the range of years stays, the model is as short as it goes, the bar stays
    mtxt, pairs = mvs[-1]
    if not any(t in alts[-1] for t in TOKENS):
        for w in list(shorter_bases(alts[-1]))[1:]:
            t = _render(w + " | {make} {model} {years}", make, mtxt, "", with_years[-1])
            if len(t) <= limit:
                return t, ["The part words were shortened to fit 80 characters."] + _abbr_note(pairs)
    # 3. last resort, even the shortest wording and the range do not fit: the years go (the wording is shortened again, as above)
    for alt in alts:
        templated = any(t in alt for t in TOKENS)
        for w in (shorter_bases(alt) if not templated else [alt]):
            t = _render(w if templated else w + " | {make} {model}", make, mtxt, "", "")
            if 0 < len(t) <= limit:
                return t, (["The years did not fit in the title."] if list(years) else []) + _abbr_note(pairs)
    # 3b. still nothing: let "Easy-Load" go as well (with the years if they fit that way, else without), so the whole machine name stays
    for alt in alts:
        if any(t in alt for t in TOKENS) or not re.search(EASY_LOAD, alt, re.I):
            continue
        for yv in (with_years[-1], ""):
            for w in list(shorter_bases(alt, drop_easy=True))[1:]:
                if re.search(EASY_LOAD, w, re.I):
                    continue                                   # only wordings that really lost it
                t = _render(w + " | {make} {model}" + (" {years}" if yv else ""), make, mtxt, "", yv)
                if 0 < len(t) <= limit:
                    return t, ["Easy-Load was left out of the title so the whole machine name fits."] + ([] if yv or not list(years) else ["The years did not fit in the title."]) + _abbr_note(pairs)
    # 4. nothing fits, not even the shortest wording without the years. The base is shortened as far as it goes and then the END of the
    #    machine's name is cut at a word boundary (the base is never what gets chopped), and the note says what is missing.
    if not any(x in alts[-1] for x in TOKENS):
        shortest = list(shorter_bases(alts[-1], drop_easy=True))[-1]
        prefix = f"{shortest} | {make} "
        room = limit - len(prefix)
        words, kept = mtxt.split(), []
        for w in words:
            if len(" ".join(kept + [w])) <= room:
                kept.append(w)
            else:
                break
        if kept:
            left_out = " ".join(words[len(kept):])
            return _render(prefix + " ".join(kept), make, mtxt, "", ""), [f"The title was cut to 80 characters: \"{left_out}\" is not in it (the description names the whole machine)."] + _abbr_note(pairs)
    t = _render(alts[-1] if any(x in alts[-1] for x in TOKENS) else alts[-1] + " | {make} {model}", make, mtxt, "", "")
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
