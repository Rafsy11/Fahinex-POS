#!/usr/bin/env bash
# Explicit override wins; the production host uses Docker Desktop for Linux.
if [[ -n "${POS_DOCKER_CONTEXT:-}" ]]; then
  export DOCKER_CONTEXT="$POS_DOCKER_CONTEXT"
elif docker context inspect desktop-linux >/dev/null 2>&1; then
  export DOCKER_CONTEXT=desktop-linux
fi

if [[ -z "${PG_CONTAINER:-}" ]]; then
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -Fxq 'fahinex_postgres'; then
    PG_CONTAINER='fahinex_postgres'
  elif docker ps --format '{{.Names}}' 2>/dev/null | grep -Fxq 'pos_postgres'; then
    PG_CONTAINER='pos_postgres'
  else
    PG_CONTAINER='fahinex_postgres'
  fi
  export PG_CONTAINER
fi
