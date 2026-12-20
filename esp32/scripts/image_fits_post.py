# PlatformIO post-build hook: run check_image_fits.py on every build (local ones too), so an
# image too big for its app slot fails at `pio run`, not in CI or on a board. See that script.
Import("env")  # noqa: F821
import os
import subprocess
import sys

def _check(source, target, env):
    build = env.subst("$BUILD_DIR")
    script = os.path.join(env.subst("$PROJECT_DIR"), "scripts", "check_image_fits.py")
    args = [sys.executable, script, os.path.join(build, "firmware.bin"),
            os.path.join(build, "partitions.bin"), "--margin", "0x10000"]
    # A variant for boards on an older table with smaller slots than this build's.
    slot = env.GetProjectOption("custom_max_slot", "")
    if slot:
        args += ["--legacy-slot", slot]
    r = subprocess.run(args)
    if r.returncode != 0:
        env.Exit(1)

env.AddPostAction("$BUILD_DIR/${PROGNAME}.bin", _check)  # noqa: F821
