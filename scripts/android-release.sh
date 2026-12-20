#!/usr/bin/env bash
# One-command Android release build:
#   build web → cap sync → signed app bundle (.aab), ready to upload to Google Play.
#
# Usage: MARKETING_VERSION=1.3.0 bash scripts/android-release.sh
#
# Same numbering as scripts/ios-release.sh: the version code is epoch seconds (always
# increasing; Play's ceiling of 2100000000 is in 2036), and MARKETING_VERSION must be above the
# hot-update line (package.json MAJOR.MINOR) so a fresh install is never offered an older update.
#
# Needs android/keystore.properties and the upload key it names: documentation/ANDROID_RELEASE.md.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f android/keystore.properties ] || { echo "✗ missing android/keystore.properties (see documentation/ANDROID_RELEASE.md)"; exit 1; }
MARKETING="${MARKETING_VERSION:?set MARKETING_VERSION, e.g. MARKETING_VERSION=1.3.0}"
[[ "$MARKETING" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "✗ MARKETING_VERSION must be X.Y.Z (got $MARKETING)"; exit 1; }
HOT_LINE=$(node -p "require('./package.json').version.split('.').slice(0,2).join('.')")
if [ "$(node -e "const [a,b]=[process.argv[1],process.argv[2]].map(v=>v.split('.').map(Number));console.log(a[0]>b[0]||(a[0]===b[0]&&a[1]>b[1])?1:0)" "$MARKETING" "$HOT_LINE")" != 1 ]; then
  echo "✗ MARKETING_VERSION $MARKETING must be above the hot-update line $HOT_LINE.x (package.json)"; exit 1
fi

# Homebrew's JDK 21 and SDK (see ANDROID_RELEASE.md) unless the environment names others.
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home}"
export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
[ -x "$JAVA_HOME/bin/java" ] || { echo "✗ no JDK at $JAVA_HOME"; exit 1; }
[ -d "$ANDROID_HOME/platforms" ] || { echo "✗ no Android SDK at $ANDROID_HOME"; exit 1; }

# Public app settings (Supabase, Sentry). Without them the build has no accounts or gallery.
set -a
# shellcheck disable=SC1091
if [ -f .env ]; then source .env; else source .env.example; fi
set +a
: "${VITE_SUPABASE_URL:?missing from .env}" "${VITE_SUPABASE_ANON_KEY:?missing from .env}"

BUILD=$(date +%s)
export VITE_VERSION="$MARKETING"
export VITE_COMMIT_HASH="$(git rev-parse HEAD)"
export VITE_BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export VITE_COMMIT_MESSAGE="$(git log -1 --pretty=%s | tr -d '"`\\$')"
export NODE_ENV=production
echo "▶ ChromaBay Android release: version $MARKETING, code $BUILD"

npm run build
# Guards: the version and the server settings must actually be in the built bundle.
grep -rqF "$VITE_COMMIT_HASH" build/_app || { echo "✗ build is missing the baked-in version/commit"; exit 1; }
grep -rqF "$VITE_SUPABASE_URL" build/_app || { echo "✗ build is missing the Supabase settings"; exit 1; }
npx cap sync android

(cd android && ./gradlew --console=plain bundleRelease -PappVersionCode="$BUILD" -PappVersionName="$MARKETING")
AAB=android/app/build/outputs/bundle/release/app-release.aab
"$JAVA_HOME/bin/jarsigner" -verify "$AAB" | grep -q "jar verified" || { echo "✗ the bundle isn't signed"; exit 1; }
echo "✅ $AAB (version $MARKETING, code $BUILD). Upload it in Play Console: documentation/ANDROID_RELEASE.md"
