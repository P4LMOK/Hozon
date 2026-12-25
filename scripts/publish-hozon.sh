#!/bin/bash
# MOD HOZON: copy of scripts/publish-plugins.sh (single-branch mode only) plus the runtime step.
# The build branch is named "dist" (not plugins/v<version> as upstream).
# Difference from upstream: after `npm run build:manifest` it runs scripts/build-runtime.mjs,
# which writes .dist/runtime.js (committed because the whole .dist folder is added).

if [ -z "$GITHUB_STEP_SUMMARY" ]; then
    GITHUB_STEP_SUMMARY="/dev/stdout"
fi

current=`git rev-parse --abbrev-ref HEAD`
version=`node -e "console.log(require('./package.json').version);"`
dist="dist"

echo "Publishing plugins: $current -> $dist (package version $version)"

exists=`git show-ref refs/heads/$dist`

if [ -n "$exists" ]; then
    git branch -D $dist
fi

git checkout --orphan $dist 2>&1

if [ $? -eq 1 ]; then
    echo "❌ ERROR: Failed to create branch $dist"
    exit 1
fi

git reset
rm -rf .js
npm run clean:multisrc
if ! npm run build:multisrc; then
    echo "❌ ERROR: Multisrc plugin generation failed"
    exit 1
fi
echo "Compiling TypeScript..."
npx tsc --project tsconfig.production.json
npm run build:manifest

if [ ! -d ".dist" ] || [ -z "$(ls -A .dist)" ]; then
    echo "❌ ERROR: Manifest generation failed - .dist is missing or empty"
    exit 1
fi

# MOD HOZON: build the plugin runtime (never fails the publish)
echo "Building Hozon runtime..."
node scripts/build-runtime.mjs 2>> $GITHUB_STEP_SUMMARY || echo "⚠️ build-runtime failed (ignored)"

# Copy plugins to legacy path (.js/src/plugins) for backward compatibility
echo "Copying .js/plugins -> .js/src/plugins"
mkdir -p .js/src
cp -r .js/plugins .js/src/plugins
git add -f public/static .dist .js/src/plugins total.svg
git commit -m "chore: Publish Plugins"
git push -f origin $dist 2>&1
git checkout -f $current 2>&1
echo "✅ Published to $dist"
