def word_count(text):
    if not text or not text.strip():
        return 0
    return len(text.split())


def title_case(text):
    if not text:
        return ""
    words = text.split()
    return " ".join(word.capitalize() for word in words)


def truncate(text, limit, suffix='...'):
    if limit < len(suffix) + 1:
        raise ValueError("Limit must be at least len(suffix) + 1")
    if len(text) <= limit:
        return text
    return text[:limit - len(suffix)] + suffix


def char_frequency(text):
    counts = {}
    if not text:
        return counts
    for char in text.lower():
        if 'a' <= char <= 'z':
            counts[char] = counts.get(char, 0) + 1
    return counts
