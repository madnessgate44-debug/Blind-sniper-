import re

def slugify(text):
    if not text:
        return ""
    lowered = text.lower()
    slug = re.sub(r'[^a-z0-9]+', '-', lowered)
    return slug.strip('-')
