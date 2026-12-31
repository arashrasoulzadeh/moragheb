.DEFAULT_GOAL := help
PNPM ?= pnpm
COMPOSE ?= docker compose -f docker/docker-compose.yml

.PHONY: help install env build dev demo test typecheck lint check clean infra-up infra-down migrate db-studio docker-up docker-down logs

help:
	@printf '%s\n' 'install env build dev demo test typecheck lint check clean' 'infra-up infra-down migrate db-studio docker-up docker-down logs'

install:
	$(PNPM) install --frozen-lockfile

env:
	@test -f .env || cp .env.example .env

build:
	$(PNPM) build

dev:
	$(PNPM) dev

demo:
	MORAGHEB_STORAGE=memory $(PNPM) dev

test:
	$(PNPM) test

typecheck:
	$(PNPM) typecheck

lint:
	$(PNPM) lint

check: typecheck test

clean:
	$(PNPM) clean

infra-up:
	$(COMPOSE) up -d postgres redis

infra-down:
	$(COMPOSE) stop postgres redis

migrate:
	$(PNPM) db:migrate

db-studio:
	$(PNPM) db:studio

docker-up:
	$(COMPOSE) up -d --build

docker-down:
	$(COMPOSE) down

logs:
	$(COMPOSE) logs -f
