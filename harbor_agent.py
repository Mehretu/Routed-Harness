"""Harbor 0.28.0 custom agent adapter wrapping harbor.agents.installed.pi.Pi for Copperline."""

from __future__ import annotations

import os
from dataclasses import replace
from pathlib import Path
from typing import override

from harbor.agents.installed.pi import Pi
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

REPO_ROOT = Path(__file__).resolve().parent
EXTENSION_DIR = REPO_ROOT / "extensions" / "copperline-route"
POLICY_FILE = REPO_ROOT / "policy.json"


class CopperlinePi(Pi):
    """Harbor Pi agent pinned to 1.8.0 that installs copperline-route and propagates multi-provider keys."""

    @staticmethod
    @override
    def name() -> str:
        return "copperline-pi"

    @classmethod
    @override
    def resolve_model_connection_config(cls, model_name, resolve_env, **options):
        access = super().resolve_model_connection_config(model_name, resolve_env, **options)
        merged_env = dict(access.env)
        for key in (
            "GEMINI_API_KEY",
            "GEMINI_API_KEYS",
            "OPENROUTER_API_KEY",
            "COPPERLINE_ENGINE",
            "COPPERLINE_MODE",
            "COPPERLINE_POLICY_PATH",
            "COPPERLINE_TRACE_DIR",
        ):
            if key not in merged_env and os.environ.get(key):
                merged_env[key] = os.environ[key]
        if not merged_env.get("GEMINI_API_KEY") and merged_env.get("GEMINI_API_KEYS"):
            first_key = next((k.strip() for k in merged_env["GEMINI_API_KEYS"].split(",") if k.strip()), "")
            if first_key:
                merged_env["GEMINI_API_KEY"] = first_key
        return replace(access, env=merged_env)

    @classmethod
    @override
    def check_model_credentials(cls, connection, *, kwargs, env, explicit_env=None):
        model_id = (connection.provider or "") if hasattr(connection, "provider") else ""
        # Copperline virtual router ("copperline/auto") dispatches to google and openrouter dynamically.
        if model_id == "copperline":
            has_google = bool(
                connection.env.get("GEMINI_API_KEY")
                or connection.env.get("GEMINI_API_KEYS")
                or os.environ.get("GEMINI_API_KEY")
                or os.environ.get("GEMINI_API_KEYS")
            )
            has_openrouter = bool(connection.env.get("OPENROUTER_API_KEY") or os.environ.get("OPENROUTER_API_KEY"))
            if not (has_google or has_openrouter):
                raise ValueError("CopperlinePi requires GEMINI_API_KEY or OPENROUTER_API_KEY.")
            return
        super().check_model_credentials(connection, kwargs=kwargs, env=env, explicit_env=explicit_env)

    @override
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        # Install copperline-route into Pi's auto-discovered global extension directory inside the container.
        await self.exec_as_agent(
            environment,
            command=(
                'AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" && '
                'rm -rf /tmp/copperline-route && '
                'mkdir -p /tmp/copperline-route "$HOME/.pi/agent/extensions" "$AGENT_DIR/extensions"'
            ),
        )
        await environment.upload_dir(EXTENSION_DIR, "/tmp/copperline-route")
        await environment.upload_file(POLICY_FILE, "/tmp/copperline-route/policy.json")
        await self.exec_as_agent(
            environment,
            command=(
                'AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" && '
                'rm -rf "$HOME/.pi/agent/extensions/copperline-route" "$AGENT_DIR/extensions/copperline-route" && '
                'cp -r /tmp/copperline-route "$HOME/.pi/agent/extensions/copperline-route" && '
                'if [ "$AGENT_DIR" != "$HOME/.pi/agent" ]; then cp -r /tmp/copperline-route "$AGENT_DIR/extensions/copperline-route"; fi && '
                'ls -la "$AGENT_DIR/extensions/copperline-route/index.ts"'
            ),
        )
        await super().run(instruction, environment, context)
