"""The sight test's picture and code word for F99.

A code word is drawn in black blocks on a white PNG, using a small built-in font
and the standard library only.  A model passes only by reading the whole word
back.
"""
from __future__ import annotations

import secrets
import struct
import zlib
from typing import Dict, List

from .records import InvalidInput

# 5 by 7 letters, rows top to bottom: only the ones no model takes for another. Skill 71 draws its own sight test with the
# same shapes, and every model tried read them, while smaller ones (3 by 5) were misread.
_FONT_TEXT = {
    "A": "01110/10001/10001/11111/10001/10001/10001",
    "E": "11111/10000/10000/11110/10000/10000/11111",
    "F": "11111/10000/10000/11110/10000/10000/10000",
    "H": "10001/10001/10001/11111/10001/10001/10001",
    "K": "10001/10010/10100/11000/10100/10010/10001",
    "L": "10000/10000/10000/10000/10000/10000/11111",
    "M": "10001/11011/10101/10101/10001/10001/10001",
    "P": "11110/10001/10001/11110/10000/10000/10000",
    "R": "11110/10001/10001/11110/10100/10010/10001",
    "T": "11111/00100/00100/00100/00100/00100/00100",
    "X": "10001/10001/01010/00100/01010/10001/10001",
    "Y": "10001/10001/01010/00100/00100/00100/00100",
    "Z": "11111/00001/00010/00100/01000/10000/11111",
}
_GLYPHS: Dict[str, List[str]] = {char: rows.split("/") for char, rows in _FONT_TEXT.items()}
CODE_ALPHABET = "".join(_GLYPHS)

_GLYPH_WIDTH = 5
_GLYPH_HEIGHT = 7
_GLYPH_GAP = 1


def check_code_word(code_word: str) -> str:
    if not isinstance(code_word, str) or not (4 <= len(code_word) <= 12):
        raise InvalidInput("a code word is 4 to 12 capital letters")
    for char in code_word:
        if char not in _GLYPHS:
            raise InvalidInput(f"a code word uses only the letters {CODE_ALPHABET}")
    return code_word


def make_code_word(length: int = 7) -> str:
    """Never the same letter twice in a row: a model that sees can read the two as one."""
    if not isinstance(length, int) or isinstance(length, bool) or not (4 <= length <= 12):
        raise InvalidInput("a code word is 4 to 12 characters long")
    word = ""
    while len(word) < length:
        word += secrets.choice([char for char in CODE_ALPHABET if char != word[-1:]])
    return word


def _chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def make_code_picture_png(code_word: str, *, scale: int = 18, margin: int = 36) -> bytes:
    """A grayscale PNG with the code word drawn in black blocks on white."""
    word = check_code_word(code_word)
    if not isinstance(scale, int) or isinstance(scale, bool) or scale < 4:
        raise InvalidInput("scale is a whole number of at least 4")
    if not isinstance(margin, int) or isinstance(margin, bool) or margin < 0:
        raise InvalidInput("margin is a whole number of at least 0")
    columns = len(word) * _GLYPH_WIDTH + (len(word) - 1) * _GLYPH_GAP
    width = margin * 2 + columns * scale
    height = margin * 2 + _GLYPH_HEIGHT * scale
    rows = [bytearray(b"\xff") * width for _ in range(height)]
    black = b"\x00" * scale
    for index, char in enumerate(word):
        left = margin + index * (_GLYPH_WIDTH + _GLYPH_GAP) * scale
        for gy, line in enumerate(_GLYPHS[char]):
            top = margin + gy * scale
            for gx, bit in enumerate(line):
                if bit == "1":
                    start = left + gx * scale
                    for y in range(top, top + scale):
                        rows[y][start:start + scale] = black
    raw = b"".join(b"\x00" + bytes(row) for row in rows)
    header = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", header)
        + _chunk(b"IDAT", zlib.compress(raw, 9))
        + _chunk(b"IEND", b"")
    )


def normalize_answer(text: str) -> str:
    if not isinstance(text, str):
        return ""
    return text.strip().strip(" \t\r\n.,!?:;\"'`*").upper()


def code_word_matches(answer: str, code_word: str) -> bool:
    return normalize_answer(answer) == code_word
