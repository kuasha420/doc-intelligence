.PHONY: up down logs test eval clean

up:
	docker compose up -d --build

down:
	docker compose down

logs:
	docker compose logs -f --tail=100

test:
	pnpm -r test
	@if [ -d services/doc-engine/.venv ]; then \
		services/doc-engine/.venv/bin/pytest services/doc-engine; \
	else \
		pytest services/doc-engine; \
	fi

eval:
	@if [ -d services/doc-engine/.venv ]; then \
		services/doc-engine/.venv/bin/python benchmarks/run_eval.py; \
	else \
		python3 benchmarks/run_eval.py; \
	fi

clean:
	docker compose down -v --remove-orphans
	rm -rf storage/ test-results/ playwright-report/
