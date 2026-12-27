"""What the stand-in model writes and sees for a page job of the walk's bakery, and the pictures of its media library.

It answers the page worker's and the look's own requests, as the company's model would, and nothing else: every answer goes
back through the worker, Skill 71's runner, its checks and its reviewer's receipt. Skill 71's own checks judge the page made
from these words; nothing here answers for them. The owner's names are not known here: each is read from the brief.
"""
import base64
import io
import json
import re
import sys
from functools import cache
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[4]))
from engine.host.models import sight  # noqa: E402

# What the owner answers before the page is written, as the agent sends it to offer.answer; {location} is the company's own.
ANSWERS = {
    "business_name": "Walk Bakery", "offer_name": "Evening Bread Class",
    "offer_description": "A two hour evening class where busy people learn to bake their own bread.",
    "audience": "Busy parents near the bakery who want calm evenings",
    "offer_transformation": "They bake a good loaf at home every week without stress",
    "pains": "No time; Bread that fails; Shop bread full of additives", "deliverables": "One live class; A starter jar; A recipe card; A printed baking plan; A class recording",
    "funnel_shape": "One offer", "logo_colors": "#3B2A1E and #FFFFFF", "design_style": "A", "price": "$97", "checkout_url": "https://pay.example.com/bread",
    "checkout_price": "$97", "page_pictures": "\n".join(
        f"https://storage.googleapis.com/msgsndr/{{location}}/media/bread{n}.png Bread on the table, picture {n}" for n in range(1, 13))}
# Optional answers the owner also gives. An engine since 1.0.21 refuses the founder letter's first-person claim when the owner named no
# founder story, so the walk and the PAGEWRITER tests give one; ANSWERS itself stays the required questions and their order.
EXTRA_ANSWERS = {"founder_story": "We have baked bread in our shop for decades and teach people like you across our counter each day."}
# the palette Skill 71's intake falls back to when a client gives no color: never on a client's page
INTAKE_COLOURS = ("#3D5A6C", "#8FA3AF", "#E07A5F", "#1F2933", "#1A1A1A")

TITLE, CLOSING = "{offer_name} by {business_name}", "Your own bread can be on the table this week."
# section: headline, body, button, short line under it
WORDS = {
    "1": ("Bake a good loaf at home every week", "{offer_name} is a calm two hour evening for busy parents who want fresh bread, an easy plan "
          "and a kitchen that feels like theirs again.", "Save my place in class", "One evening. One price."),
    "2": ("Your evenings are already full", "You want to bake, but everyday responsibilities stretch past supper, and every recipe demands "
          "something impossible: an entire uninterrupted weekend.", "Give me one evening", "Two hours is enough."),
    "3": ("The last loaf came out flat", "You followed instructions carefully, yet everything turned heavy. Nobody described how properly "
          "developed dough should actually feel underneath your fingers.", "Show me the dough", "You learn by touch."),
    "4": ("Shop bread has a long label", "You read the packet during breakfast and discover unfamiliar additives. "
          "You continue buying because homemade alternatives always seemed complicated.", "Bake my own bread", "You choose what goes in."),
    "5": ("That is why we teach bread in one evening.", "You learn by doing it once, beside a baker, with your own hands.", "Come and bake with us",
          "Join the class."),
    "8": ("Bread without the worry", "You know what the dough needs, so baking becomes the quiet part of your week and no longer another task.", "", ""),
    "9": ("A breakfast you made", "Your family sits down to a loaf that came out of your own oven, still warm, with nothing in it to explain.", "", ""),
    "10": ("A skill that stays", "Next week you can bake again, with the same jar and the same card.", "Start with one loaf", "Your evening is waiting."),
}
PERSONAS = ("Parents home late who want fresh bread.", "Beginners whose loaves came out flat.", "Shoppers tired of long labels.")
INCLUDED = (("The live class", "Two hours beside a baker, from plain flour to a finished loaf that you shaped."), ("The starter jar", "A living starter to take home, feed, and use for each loaf after this one."),
            ("The recipe card", "One loaf on one card, in plain steps you can follow with floury hands."), ("The dough lesson", "Learn by touch when dough is ready, so you stop guessing."),
            ("The weekly plan", "Fit one loaf into a busy week."))
STEPS = ("Choose your place in the class and pay for it on the next page, which opens from every button you see here.", "Look for the message that confirms your place, and keep it where you can find it again before the class.",
         "Tell the people at home that this one evening is yours, and ask a friend along if you would like company.", "Clear a small space in your own kitchen for the starter jar that you will bring back home with you.",
         "Come to the class in clothes that may meet some flour, and bring nothing else but your two hands.", "Work your own dough with the baker right beside you, and ask every question about bread that you have.",
         "Take home the starter jar and the recipe card, and bake your next loaf in the same week.")
LETTER = {
    "message": "Dear baker at heart, we are writing to you because we meet people like you each day across our counter in the shop.",
    "struggle": "You tell us there is no time. You tell us that the loaf failed and that you felt foolish for trying. We hear it often, and it is never foolish.",
    "decision": "So we decided to stop only selling bread and to start teaching it.",
    "reason": "A good loaf at home should not depend on a free weekend.",
    "invite": "Come to the {offer_name} and save your place today.",
    "close": "Picture the smell in your kitchen next week, and the people who will come to find it. That loaf can be yours.",
    "signature": "{business_name}"}


def section(brief, title):
    """The text under one heading of the brief."""
    return brief.split(f"\n## {title}", 1)[1].split("\n", 1)[1].split("\n## ", 1)[0].strip()


def with_the_owners_names(write):
    """The writer's words with the names the owner gave, as the brief tells them."""
    def written(brief):
        said = json.loads(section(brief, "What the owner said").split("\n\n", 1)[0])
        return re.sub(r"\{(business_name|offer_name)\}", lambda name: said[name[1]], write(brief))
    return written


@with_the_owners_names
def manuscript(brief):
    names = {one["section"]: one["name"] for one in json.loads(section(brief, "The sections, their work and their limits"))}
    labels = re.findall(r"(?:part n>: <label>`: |; )(\d) ([A-Z][\w ]+)", section(brief, "copy/internal-manuscript.md").replace("Part <n>", "part n>"))
    out = []
    for number, name in names.items():
        out.append(f"## Section {number}: {name}")
        if number in WORDS:
            headline, body, button, under = WORDS[number]
            out += [headline, body] + ([f"**[CTA BUTTON: {button}]**", f"[CTA MICROCOPY: {under}]"] if button else [])
        elif number == "6":
            out += ["Who this class is for", "\n".join(f"- {one}" for one in PERSONAS)]
        elif number == "7":
            out += ["What you get", "\n".join(f"- {one}: {what}" for one, what in INCLUDED)]
        elif number == "11":
            out += ["How it works", "\n".join(f"{n}. {one}" for n, one in enumerate(STEPS, 1))]
        else:
            for (n, label), part in zip(labels, ("message", "struggle", "decision", "reason", "invite", "close")):
                out += [f"### Part {n}: {label}", LETTER[part]]
            out.append(LETTER["signature"])
    return "\n\n".join(out) + "\n"


@with_the_owners_names
def public(brief):
    link = json.loads(section(brief, "copy/copy-manifest.json").split("\n\n", 1)[1])["cta_destination"]
    out = []
    for number in map(str, range(1, 13)):
        if number in WORDS:
            headline, body, button, under = WORDS[number]
            out += [headline, body] + ([f"[{button}]({link})", under] if button else [])
        elif number == "6":
            out += ["Who this class is for", *PERSONAS]
        elif number == "7":
            out += ["What you get", *(text for one in INCLUDED for text in one)]
        elif number == "11":
            out += ["How it works", *(f"{n}. {one}" for n, one in enumerate(STEPS, 1))]
        else:
            out += LETTER.values()
    return "\n\n".join([*out, CLOSING, "{business_name}"]) + "\n"


@with_the_owners_names
def manifest(brief):
    made = json.loads(section(brief, "copy/copy-manifest.json").split("\n\n", 1)[1])
    made["title"], made["parts"]["closing"]["headline"], made["copy"] = TITLE, CLOSING, {}
    for one in made["ctas"]:
        one["label"] = WORDS[one["section"]][2]
    pictures = re.findall(r"^- (IMG-\d+):", section(brief, "The owner's pictures"), re.M)
    slots = iter(pictures * 5)
    made["pictures"] = {number: {slot: [next(slots) for _ in held] if isinstance(held, list) else next(slots) for slot, held in one.items()}
                        for number, one in made["pictures"].items()}
    items = {"6": [{"text": one} for one in PERSONAS], "7": [{"title": one, "text": what} for one, what in INCLUDED],
             "11": [{"number": f"{n}.", "text": one} for n, one in enumerate(STEPS, 1)]}
    heads = {"6": "Who this class is for", "7": "What you get", "11": "How it works"}
    for row in json.loads(section(brief, "The layout").split("\n\n", 1)[1]):
        number, words = row["section"], {}
        if number == "12":
            words = {part: [text] for part, text in LETTER.items()}
        else:
            headline, body, _, under = WORDS.get(number, (heads.get(number), None, "", ""))
            for name, rule in row["copy"].items():
                if rule["kind"] == "items":
                    words[name] = items[number]
                elif name == "headline" and headline:
                    words[name] = headline
                elif name in ("support", "body") and body:
                    words[name] = [body]
                elif name in ("microcopy", "closing") and under:
                    words[name] = under if rule["kind"] == "text" else [under]
        made["copy"][number] = words
    return json.dumps(made, indent=1)


def review(messages, marks):
    """A reviewer's answer with these marks and a 9 for every other criterion the brief names."""
    note = "Read against the brief: the promise, the reader and the limits hold in the words on disk."
    named = re.search(r"^Criteria the review must score: (.+)$", str(messages[1]["content"]), re.M)
    wanted = named[1].split(", ") if named else ["finished_words"]
    return json.dumps({"criteria": {**{name: {"score": 9, "note": note} for name in wanted}, **marks}, "verdict": "pass", "defects": ""})


def fonts(brief):
    text = section(brief, "font-action-plan/font-map.json")
    for role, family in (("display", "Playfair Display"), ("body", "Source Sans 3"), ("accent", "Jost")):
        text = text.replace(f"<the {role} family>", family)
    made = json.loads(text)
    made["font_rationale"] = "A warm serif for the promise, a plain sans for the steps, and a light sans for the small lines."
    for one in made["families"].values():
        one["css2_request"] = f"https://fonts.googleapis.com/css2?family={one['family'].replace(' ', '+')}:wght@400;700&display=swap"
    return json.dumps(made, indent=1)


def actions(brief):
    link = re.search(r"which is (\S+) for all", brief)[1]
    return "| Section | Button | Leads to |\n| --- | --- | --- |\n" + "".join(
        f"| {number} | {words[2]} | {link} |\n" for number, words in WORDS.items() if words[2])


def second_angle(brief):
    now = json.loads(section(brief, "Version A's words in the places that change").split("\n\nWrite new words", 1)[0])
    if "claim" in now:
        return json.dumps({"claim": "Fresh bread from your own oven every week"})
    if "button_label" in now:
        return json.dumps({"button_label": "Keep a place for me"})
    new = {"headline": "The smell of your own bread tonight", "support": ["One calm evening is all it takes to learn a loaf you will bake for years."],
           "body": ["You bake it once with us, and then the loaf is yours for good."]}
    for words in now["copy"].values():
        for name, was in words.items():
            words[name] = new.get(name, was) if name != "headline" or was == WORDS["1"][0] else "This is why one evening is enough."
    return json.dumps({**now, "form_headline": "Take the first loaf home with you."})


WRITERS = {"copy/internal-manuscript.md": manuscript, "copy/public-copy.md": public, "copy/copy-manifest.json": manifest,
           "font-action-plan/font-map.json": fonts, "font-action-plan/action-plan.md": actions}


@cache
def picture(name):
    """A picture of the page, in the size its map names."""
    size = (240, 64) if "logo" in name else (780, 900) if "mobile" in name else (1600, 900)
    kept, drawn = io.BytesIO(), Image.new("RGB", size, "#b08d57")
    ImageDraw.Draw(drawn).ellipse([size[0] // 4, size[1] // 8, size[0] * 3 // 4, size[1] * 7 // 8], fill="#f2e8cf")
    kind = name.rpartition(".")[2]
    drawn.save(kept, kind)
    return kept.getvalue(), f"image/{kind}"


FONTS = ("fonts.googleapis.com", "fonts.gstatic.com")


def typeface(host, path):
    """Google Fonts: every family it is asked for is answered with one real typeface, Source Sans 3 (SIL Open Font License)."""
    if host == FONTS[1]:
        return (Path(__file__).parent / "source-sans-3-latin.woff2").read_bytes(), "font/woff2"
    families = [one.split(":")[0] for one in parse_qs(urlsplit(path).query).get("family", [])]
    return "".join(f'@font-face {{ font-family: "{one}"; font-weight: 200 900; src: url(https://{FONTS[1]}/face.woff2) format("woff2"); }}\n'
                   for one in families).encode(), "text/css"


def letters_of(shown, pack):
    """The word of either sight test, read from the picture itself."""
    grey = Image.open(io.BytesIO(shown)).convert("L")
    dark = lambda x, y: "1" if grey.getpixel((x, y)) < 128 else "0"  # noqa: E731
    if grey.height == 48 + 5 * 16:  # the app's own (engine/host/models/sight.py): 3 by 5 blocks of 16 pixels
        glyphs = {tuple(rows): letter for letter, rows in sight._GLYPHS.items() if letter in sight.CODE_ALPHABET}
        return "".join(glyphs[tuple("".join(dark(24 + (4 * n + x) * 16 + 8, 24 + y * 16 + 8) for x in range(3)) for y in range(5))]
                       for n in range((grey.width - 48 + 16) // 64))
    # Skill 71's: 5 by 7 squares of 18 pixels
    glyphs = json.loads(next(pack.glob("71-*/assets/visual-standards/sight-test/letters.json")).read_text())
    rows = [["".join(dark((2 + 6 * n + x) * 18 + 9, (2 + y) * 18 + 9) for x in range(5)) for y in range(7)]
            for n in range((grey.width // 18 - 3) // 6)]
    return "".join(next(letter for letter, shape in glyphs.items() if shape == row) for row in rows)


def seen(content, pack):
    """What the model says to pictures: a sight test is read, a page gets a good score for each line it is asked."""
    shown = [part["image_url"]["url"].split(",", 1)[1] for part in content if part["type"] == "image_url"]
    if len(shown) == 1:
        return letters_of(base64.b64decode(shown[0]), pack)
    asked = json.loads(content[0]["text"].split("\n\n", 1)[1])
    note = "In section 1 the heading and the button line up and every word is easy to read."
    return json.dumps({"scores": {line: {"score": 9, "note": note} for line in asked["lines_to_score"]}, "automatic_failures": []})


def completion(words):
    return {"choices": [{"index": 0, "message": {"role": "assistant", "content": words}, "finish_reason": "stop"}]}


def answer(messages, pack):
    """The model's answer to one request of a page job, whose pack is unpacked at `pack`; None when the request is somebody else's."""
    content = messages[-1]["content"]
    if isinstance(content, list) and any(part["type"] == "image_url" for part in content):
        return seen(content, pack)
    system, asked = str(messages[0]["content"]), str(content)
    if system.startswith("You are the independent reviewer for Skill 71."):
        note = "Read against the brief: the promise, the reader and the limits hold in the words on disk."
        return review(messages, {name: {"score": 9, "note": note} for name in ("clarity", "truth to the owner's answers", "voice")})
    if not system.startswith("You are the page worker for Skill 71."):
        return None
    wanted = re.findall(r"^- (\S+)$", asked.rsplit("## Expected outputs", 1)[1], re.M)
    return json.dumps({"files": {name: WRITERS.get(name, second_angle)(asked) for name in wanted}})
