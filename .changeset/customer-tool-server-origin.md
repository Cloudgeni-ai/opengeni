---
"@opengeni/runtime": patch
"@opengeni/observability": patch
"@opengeni/config": patch
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

Operators can tell their own tool (MCP) server outages from customers'. The MCP lifecycle and tool-call metrics gain an `origin` label (`platform` or `customer`; servers a customer attached are `customer`), and a turn a customer's required tool server failed counts as `failure_origin="customer_tool_server"`, not as a platform failure. The critical `OpenGeniMcpStrictConnectFailed` alert and the MCP failure-ratio alerts now cover only servers Opengeni runs (series without the label still count), and the new warning `OpenGeniCustomerMcpStrictConnectFailed` tracks customers' servers. Existing metric names and labels, API and SDK shapes, and what customers see are unchanged.
