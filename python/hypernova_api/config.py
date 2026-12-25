import re
from urllib.parse import urlsplit

DEFAULT_BASE_URL = "https://hypernova.xyz/api/v1"
LOOPBACK = {"localhost", "127.0.0.1", "::1"}


class ConfigError(ValueError):
    """The base URL or the key cannot be used as given."""


def checked_base_url(base_url):
    # Checked on the raw text, because every later error can show a part of it.
    if "@" in base_url:
        raise ConfigError("The base URL must not carry a user name or a password")
    # urlsplit keeps a trailing space, which http.client then refuses.
    try:
        parts = urlsplit(base_url.strip())
        parts.port
        (parts.hostname or "").encode("idna")
    except ValueError as err:
        raise ConfigError(f"The base URL is not a valid URL: {err}") from err
    if parts.scheme != "https" and not (parts.scheme == "http" and parts.hostname in LOOPBACK):
        raise ConfigError("The base URL must start with https://, so the key is never sent in the clear")
    if not parts.hostname:
        # http.client reads an empty host as this machine.
        raise ConfigError("The base URL names no host")
    # http.client refuses these with errors of its own, and only once a call is made.
    if not parts.path.isascii() or re.search(r"[\x00-\x20\x7f]", parts.netloc + parts.path):
        raise ConfigError("The base URL holds a space, a control character or a path that is not ASCII")
    return parts


def checked_api_key(api_key):
    api_key = api_key.strip()
    # http.client's own error would show the whole header, key included.
    if not api_key or not api_key.isascii() or not api_key.isprintable() or " " in api_key:
        raise ConfigError("The API key holds whitespace or a character no key has: set it again from the key as the app showed it")
    return api_key
