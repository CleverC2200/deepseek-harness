# Agent Note: Pin the model selection for a turn

Status: implemented

English | [中文](2026-12-04-turn-model-selection.zh.md)

## Problem

Changing the model while a tool runs can make the next request in the same turn use a different provider, model, or reasoning effort. The same turn may span multiple requests, including retries and requests that incorporate steering.

## Decision

`DSH-007` makes the [Session Controller](../../../../packages/api/session-controller/README.md#use-this-package) hold the provider, model, and reasoning effort selected when a turn starts. The controller accepts model changes during the turn and records the most recent valid selection for the next turn. The agent loop and provider adapters retain their existing responsibilities.

## Alternatives considered

**Apply changes between requests.** Assembling a new request after tool execution can mix models within the turn even though retries of the same request keep their original model.

## Consequences

The recorded selection can differ from the model serving the current turn. The regression covers model requests after tools and steering, automatic retries, and the opening request of the next turn. Remove the company change when the upstream Session Controller provides the same behavior.
