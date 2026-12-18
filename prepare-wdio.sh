#!/bin/bash
set -euo pipefail

plugin_id=$(node -p "require('./manifest.json').id")
template=tests/defaults/test_vault/.obsidian
plugin_dir="$template/plugins/$plugin_id"
mkdir -p "$plugin_dir" tests/specs_gen tests/test_outputs
cp manifest.json styles.css main.js "$plugin_dir/"
printf '["%s"]\n' "$plugin_id" > "$template/community-plugins.json"

# Generate specs before WebdriverIO resolves its spec globs.
rm -f tests/specs_gen/*.e2e.ts
for suite in tests/defaults/test_vault_suites/*/; do
    name=$(basename "$suite")
    case "$name" in ng_*) continue ;; esac
    cp tests/defaults/specs/template.e2e.ts "tests/specs_gen/$name.e2e.ts"
done

# Reset only disposable test vaults and container settings.
rm -rf tests/test_vault tests/test_config
cp -R tests/defaults/test_vault tests/defaults/test_config tests/
