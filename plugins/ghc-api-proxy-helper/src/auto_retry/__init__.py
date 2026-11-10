"""auto-retry: the MCP half of ghc-api-proxy's automatic retry path.

The proxy, when a turn ends in a way the client would otherwise see as a hard API error — or not at all, as with a response cut off at the token limit — synthesizes a call to the `turn_interrupted` tool exposed here.
The tool records what happened and answers with the configured continue-instruction, so the agent keeps going instead of stopping.
"""

__all__ = ["__version__"]

__version__ = "0.1.0"
