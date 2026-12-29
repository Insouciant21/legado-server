.PHONY: l10n-server plugin-server-zip server-build server-fatjar server-check server-reload server-reload-web server-rebuild server-up

l10n-server:
	msgfmt --check -o plugin/legado-server.koplugin/l10n/zh_CN/legado-server.mo plugin/legado-server.koplugin/l10n/zh_CN/legado-server.po

plugin-server-zip: l10n-server
	mkdir -p dist
	cd plugin && zip -qr ../dist/legado-server.koplugin.zip legado-server.koplugin

server-build:
	cd server && ./gradlew jar

server-fatjar:
	cd server && ./gradlew fatJar distZip --no-daemon

server-check:
	cd server/web && npm ci && npm run build

server-reload:
	bash server/scripts/fast-deploy.sh

server-reload-web:
	bash server/scripts/fast-deploy.sh --web

server-rebuild:
	docker compose --env-file .env -f server/compose.server.yml up -d --build

server-up:
	docker compose --env-file .env -f server/compose.server.yml up -d
