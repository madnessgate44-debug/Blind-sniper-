def word_count(text):
    if not text or not text.strip():
        return 0
    return len(text.split())


def title_case(text):
    if not text:
        return ""
    words = text.split()
    return " ".join(word.capitalize() for word in words)


def truncate(text, limit):
    if limit < 4:
        raise ValueError("Limit must be at least 4")
    if len(text) <= limit:
        return text
    return text[:limit - 3] + "..."
