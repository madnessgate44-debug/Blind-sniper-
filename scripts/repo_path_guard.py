def is_safe_rel_path(path: str) -> bool:
    if not path:
        return False
    if path.startswith('/') or path.startswith('\\') or (len(path) >= 2 and path[1] == ':' and path[0].isalpha()):
        return False
    # Normalize backslashes to slashes for consistent parsing
    norm_path = path.replace('\\', '/')
    if '//' in norm_path:
        return False
    segments = norm_path.split('/')
    for seg in segments:
        if not seg or seg == '..' or seg.startswith('.'):
            return False
    return True
