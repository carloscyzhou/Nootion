#!/bin/sh
# Makes Nootion.xcodeproj on a Mac: the app's icon, then the project (needs XcodeGen: brew install xcodegen).
#   NOOTION_BUNDLE_ID=com.example.nootion sh prepare.sh
set -eu
cd "$(dirname "$0")"

NOOTION_BUNDLE_ID="${NOOTION_BUNDLE_ID:-app.nootion.mobile}"
NOOTION_BUILD="${NOOTION_BUILD:-1}"
NOOTION_VERSION="${NOOTION_VERSION:-$(plutil -extract version raw -o - ../../../package.json)}"
export NOOTION_BUNDLE_ID NOOTION_BUILD NOOTION_VERSION

# Apple wants 1024 pixels and no transparency, which a JPEG doesn't have.
icons=Nootion/Assets.xcassets/AppIcon.appiconset
sips -s format jpeg -s formatOptions best ../../web/public/icon-maskable-512.png --out "$icons/icon.jpg" > /dev/null
sips -s format png -z 1024 1024 "$icons/icon.jpg" --out "$icons/icon.png" > /dev/null
rm "$icons/icon.jpg"

xcodegen generate
