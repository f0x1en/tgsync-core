# Dev shortcuts. Once: `npm install`.

.PHONY: check host install live rust sim wasm

check: rust host ## everything CI runs except the long simulation

host: wasm ## type check and host tests
	npm run check && npm test

install: ## build the terminal app and put it in ~/.local/bin/tgsync
	npm run -s cli && install -Dm755 dist/tgsync.mjs $(HOME)/.local/bin/tgsync

live:   ## two-person test on REAL Telegram (accounts default + b logged in); KEEP=1 keeps folders
	npm run -s live -- $(if $(KEEP),--keep)

rust:   ## Rust core (core/): tests, incl. spec/vectors.json
	cd core && cargo test

sim:    ## deterministic simulation: many clients, faults, convergence check. SEEDS=n (default 10000)
	cd core && cargo run --release -q -p tgsync-sim -- --seeds $(or $(SEEDS),10000)

wasm:   ## Rust core -> WebAssembly (core/pkg-web). Without the wasm32 target, fetches CI's build
	@if rustup target list --installed 2>/dev/null | grep -qx wasm32-unknown-unknown && command -v wasm-bindgen >/dev/null; then \
	  cd core && cargo build --profile wasm -p tgsync-wasm --target wasm32-unknown-unknown && \
	  wasm-bindgen --target web --out-dir pkg-web target/wasm32-unknown-unknown/wasm/tgsync_wasm.wasm && \
	  sed -i '/^\/\* eslint-disable \*\/$$/d' pkg-web/*.d.ts && ../scripts/core-source-hash.sh > pkg-web/source.sha256 && \
	  wasm-bindgen --target nodejs --out-dir pkg target/wasm32-unknown-unknown/wasm/tgsync_wasm.wasm; \
	else scripts/fetch-wasm.sh; fi
