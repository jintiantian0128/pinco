"""Optional browser access to the pilot counters only. Never an admin credential."""
import hashlib
import hmac
import json
import secrets
import time

import jwt
from fastapi import HTTPException
from fastapi.responses import JSONResponse

PATH = "/api/v1/admin/pilot-summary"
COOKIE = "__Secure-pinco-overview"
LIFETIME = 7 * 86400
AUDIENCE = "pinco:pilot-summary:read:v1"


def same_origin(request):
    if (request.headers.get("sec-fetch-site") != "same-origin"
            or request.headers.get("x-pinco-overview") != "1"):
        raise HTTPException(403, "请从运营后台同源页面访问")


def key(token, username, password):
    if len(token) < 32 or not username or len(password) < 12:
        raise HTTPException(503, "运营总览登录暂不可用")
    context = json.dumps([AUDIENCE, username, password], separators=(",", ":")).encode()
    return hmac.new(token.encode(), context, hashlib.sha256).digest()


def response(data):
    return JSONResponse(data, headers={"Cache-Control": "private, no-store", "Vary": "Cookie"})


def remember(secret):
    now = int(time.time())
    expires = now + LIFETIME
    value = jwt.encode({"aud": AUDIENCE, "iat": now, "exp": expires, "jti": secrets.token_hex(16)},
                       secret, algorithm="HS256")
    result = response({"expires_at": expires})
    result.set_cookie(COOKIE, value, max_age=LIFETIME, secure=True, httponly=True,
                      samesite="strict", path=PATH)
    return result


def forget():
    result = response({"cleared": True})
    result.delete_cookie(COOKIE, secure=True, httponly=True, samesite="strict", path=PATH)
    return result


def expiry(request, secret):
    try:
        claims = jwt.decode(request.cookies.get(COOKIE, ""), secret, algorithms=["HS256"],
                            audience=AUDIENCE, options={"require": ["aud", "iat", "exp", "jti"]})
        return claims["exp"]
    except jwt.InvalidTokenError:
        raise HTTPException(401, "请重新登录后开启只读总览") from None
