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

CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

# 3 by 5 block glyphs, rows top to bottom.
_FONT_TEXT = {
    "A": "010/101/111/101/101",
    "B": "110/101/110/101/110",
    "C": "011/100/100/100/011",
    "D": "110/101/101/101/110",
    "E": "111/100/110/100/111",
    "F": "111/100/110/100/100",
    "G": "011/100/101/101/011",
    "H": "101/101/111/101/101",
    "I": "111/010/010/010/111",
    "J": "001/001/001/101/010",
    "K": "101/101/110/101/101",
    "L": "100/100/100/100/111",
    "M": "101/111/101/101/101",
    "N": "110/101/101/101/101",
    "O": "010/101/101/101/010",
    "P": "110/101/110/100/100",
    "Q": "010/101/101/111/011",
    "R": "110/101/110/101/101",
    "S": "011/100/010/001/110",
    "T": "111/010/010/010/010",
    "U": "101/101/101/101/111",
    "V": "101/101/101/101/010",
    "W": "101/101/101/111/101",
    "X": "101/101/010/101/101",
    "Y": "101/101/010/010/010",
    "Z": "111/001/010/100/111",
    "0": "111/101/101/101/111",
    "1": "010/110/010/010/111",
    "2": "110/001/010/100/111",
    "3": "110/001/010/001/110",
    "4": "101/101/111/001/001",
    "5": "111/100/110/001/110",
    "6": "011/100/111/101/111",
    "7": "111/001/010/010/010",
    "8": "111/101/111/101/111",
    "9": "111/101/111/001/110",
}
_GLYPHS: Dict[str, List[str]] = {char: rows.split("/") for char, rows in _FONT_TEXT.items()}

_GLYPH_WIDTH = 3
_GLYPH_HEIGHT = 5
_GLYPH_GAP = 1


def check_code_word(code_word: str) -> str:
    if not isinstance(code_word, str) or not (4 <= len(code_word) <= 12):
        raise InvalidInput("a code word is 4 to 12 capital letters or digits")
    for char in code_word:
        if char not in _GLYPHS:
            raise InvalidInput("a code word uses capital letters and digits only")
    return code_word


def make_code_word(length: int = 6) -> str:
    if not isinstance(length, int) or isinstance(length, bool) or not (4 <= length <= 12):
        raise InvalidInput("a code word is 4 to 12 characters long")
    return "".join(secrets.choice(CODE_ALPHABET) for _ in range(length))


def _chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def make_code_picture_png(code_word: str, *, scale: int = 16, margin: int = 24) -> bytes:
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
