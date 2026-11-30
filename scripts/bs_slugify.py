import re

def slugify(text):
    """
    Lowercases text, replaces runs of non-alphanumeric characters with a single hyphen,
    and strips leading and trailing hyphens.
    """
    if not text:
        return ""
    # Lowercase the text
    text = text.lower()
    # Replace runs of non-alphanumeric characters with a hyphen
    text = re.sub(r'[^a-z0-9]+', '-', text)
    # Strip leading and trailing hyphens
    text = text.strip('-')
    return text
