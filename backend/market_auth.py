"""GitHub Actions federation for the market importer only."""
from functools import lru_cache
import jwt

ISSUER = "https://token.actions.githubusercontent.com"
AUDIENCE = "https://flask-jk7n-277209-9-1430442234.sh.run.tcloudbase.com/api/v1/admin/market/import"
REPOSITORY = "jintiantian0128/pinco"
TRUST = {"repository": REPOSITORY, "repository_id": "1043549161", "repository_owner_id": "179572565",
         "ref": "refs/heads/main", "workflow_ref": REPOSITORY + "/.github/workflows/refresh-career-market.yml@refs/heads/main"}


@lru_cache(maxsize=1)
def keys():
    return jwt.PyJWKClient(ISSUER + "/.well-known/jwks", timeout=5)


def trusted(token):
    if not isinstance(token, str) or len(token) > 12000 or token.count(".") != 2:
        return False
    try:
        header = jwt.get_unverified_header(token)
        if header.get("alg") != "RS256" or not header.get("kid"):
            return False
        key = keys().get_signing_key_from_jwt(token).key
        claims = jwt.decode(token, key, algorithms=["RS256"], issuer=ISSUER, audience=AUDIENCE,
                            options={"require": ["exp", "iat", "nbf", "sub"], "strict_aud": True})
        return (all(claims.get(k) == v for k, v in TRUST.items())
                and claims.get("event_name") in ("schedule", "workflow_dispatch"))
    except (jwt.PyJWTError, OSError, ValueError, TypeError):
        return False
