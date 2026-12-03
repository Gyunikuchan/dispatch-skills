# OpenCode

Launch `subagent` with `model: "<provider/model>#<effort>"` built from the launch line's model and effort (`<provider/model>` alone when the line says `no effort set`). The model is user-configured: set it despite the tool's default guidance. When a launch rejects it, repeat with the next `else` model.

A child orchestrator has no documented model inheritance: launch it with the parent's model and effort set explicitly.
