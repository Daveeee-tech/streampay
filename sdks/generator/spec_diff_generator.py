"""Compatibility alias for spec_changelog."""
from spec_changelog import *  # noqa: F401,F403

if __name__ == "__main__":
    import sys
    from spec_changelog import main
    raise SystemExit(main())
