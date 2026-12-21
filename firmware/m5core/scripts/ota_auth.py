# Lee OTA_PASSWORD de include/secrets.h (fuera de git) y se lo pasa a espota al subir por Wi-Fi.
# Así la contraseña no vive en platformio.ini ni en variables de entorno.
# Se carga después del builder de la plataforma (no "pre:") para poder quitar --debug, que imprime la contraseña.
# Al cambiar la contraseña, la caja todavía tiene la anterior: pásala una vez en PASELE_OTA_AUTH.
import os
import re
from pathlib import Path

Import("env")  # noqa: F821  (lo inyecta PlatformIO)

password = os.environ.get("PASELE_OTA_AUTH", "")
if not password:
    secrets = Path(env.subst("$PROJECT_DIR")) / "include" / "secrets.h"  # noqa: F821
    match = re.search(r'#define\s+OTA_PASSWORD\s+"([^"]+)"', secrets.read_text(encoding="utf-8")) if secrets.exists() else None
    if not match:
        raise SystemExit("[ota] falta OTA_PASSWORD en include/secrets.h")
    password = match.group(1)

env.Replace(UPLOADERFLAGS=[f for f in env.get("UPLOADERFLAGS", []) if f != "--debug"])  # noqa: F821
env.Append(UPLOADERFLAGS=["--auth=" + password, "--port=3232"])  # noqa: F821
