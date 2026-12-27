use serde_json::{json, Value};

fn ref_schema(name: &str) -> Value {
    json!({"$ref": format!("#/components/schemas/{name}")})
}

fn json_response(description: &str, schema: Value) -> Value {
    json!({
        "description": description,
        "content": {"application/json": {"schema": schema}}
    })
}

fn error_response(description: &str) -> Value {
    json_response(description, ref_schema("Error"))
}

fn parameter(name: &str, required: bool, schema: Value) -> Value {
    json!({"name": name, "in": "query", "required": required, "schema": schema})
}

fn id_parameter() -> Value {
    json!({
        "name": "id",
        "in": "path",
        "required": true,
        "schema": {"type": "string"}
    })
}

fn bearer() -> Value {
    json!([{"bearerAuth": []}])
}

/// Build the public OpenAPI document from route contracts, not from Cloudflare
/// bindings or runtime environment values.
pub fn document(origin: &str) -> Value {
    let upload_response = ref_schema("UploadResponse");
    let error = |description| error_response(description);
    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "media.pollinations.ai",
            "version": "1.0.0",
            "description": "Media storage for Pollinations. Uploads require a secret API key; retrieval is public."
        },
        "servers": [{"url": origin}],
        "paths": {
            "/upload": {
                "post": {
                    "summary": "Upload media",
                    "security": bearer(),
                    "parameters": [
                        parameter("safe", false, json!({"type": "string", "description": "Comma-separated safety features; privacy strips supported image metadata."})),
                        {
                            "name": "Pollinations-Safe",
                            "in": "header",
                            "required": false,
                            "schema": {"type": "string"}
                        }
                    ],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "multipart/form-data": {
                                "schema": {
                                    "type": "object",
                                    "required": ["file"],
                                    "properties": {
                                        "id": {"type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"},
                                        "file": {"type": "string", "format": "binary"},
                                        "tags": {"type": "string", "description": "Comma-separated gallery tags."}
                                    }
                                }
                            },
                            "application/json": {
                                "schema": ref_schema("JsonUploadRequest")
                            },
                            "application/octet-stream": {
                                "schema": {"type": "string", "format": "binary"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("Upload successful", upload_response.clone()),
                        "202": json_response("Stored; publication is pending", upload_response),
                        "400": error("Invalid upload"),
                        "401": error("Missing or invalid API key"),
                        "403": error("A user-owned secret key is required"),
                        "409": error("Media ID already exists"),
                        "413": error("File too large"),
                        "429": error("Rate limited"),
                        "503": error("API key check unavailable")
                    }
                }
            },
            "/media": {
                "get": {
                    "summary": "List a public tag gallery",
                    "security": [],
                    "parameters": [
                        parameter("tag", true, json!({"type": "string"})),
                        parameter("limit", false, json!({"type": "integer", "minimum": 1, "maximum": 100, "default": 20})),
                        parameter("cursor", false, json!({"type": "string", "description": "Opaque cursor from nextCursor."}))
                    ],
                    "responses": {
                        "200": json_response("Page of media items", ref_schema("MediaPage")),
                        "400": error("Invalid query"),
                        "429": error("Rate limited")
                    }
                }
            },
            "/media/mine": {
                "get": {
                    "summary": "List your media library",
                    "security": bearer(),
                    "parameters": [
                        parameter("limit", false, json!({"type": "integer", "minimum": 1, "maximum": 25, "default": 20})),
                        parameter("cursor", false, json!({"type": "string"})),
                        parameter("q", false, json!({"type": "string", "maxLength": 100})),
                        parameter("source", false, json!({"type": "string", "enum": ["uploaded", "generated"]})),
                        parameter("type", false, json!({"type": "string", "enum": ["image", "video", "audio", "other"]}))
                    ],
                    "responses": {
                        "200": json_response("Page of your media items", ref_schema("LibraryPage")),
                        "400": error("Invalid query"),
                        "401": error("Missing or invalid API key"),
                        "403": error("A user-owned secret key is required"),
                        "429": error("Rate limited"),
                        "503": error("API key check unavailable")
                    }
                }
            },
            "/media/mine/{id}": {
                "delete": {
                    "summary": "Hide a generated file from your library",
                    "security": bearer(),
                    "parameters": [id_parameter()],
                    "responses": {
                        "200": json_response("File removed from your library", ref_schema("RemovedResponse")),
                        "401": error("Missing or invalid API key"),
                        "403": error("Forbidden"),
                        "404": error("Media item not found"),
                        "429": error("Rate limited")
                    }
                }
            },
            "/media/{id}": {
                "delete": {
                    "summary": "Delete an uploaded media item",
                    "security": bearer(),
                    "parameters": [id_parameter()],
                    "responses": {
                        "200": json_response("Item deleted", ref_schema("DeleteResponse")),
                        "401": error("Missing or invalid API key"),
                        "403": error("Forbidden"),
                        "404": error("Media item not found"),
                        "429": error("Rate limited"),
                        "503": error("API key check unavailable")
                    }
                }
            },
            "/media/{id}/extend": {
                "post": {
                    "summary": "Extend a file in your media library",
                    "security": bearer(),
                    "parameters": [id_parameter()],
                    "requestBody": {
                        "required": true,
                        "content": {"application/json": {"schema": ref_schema("ExtendRequest")}}
                    },
                    "responses": {
                        "200": json_response("Confirmed expiry", ref_schema("ExtendResponse")),
                        "400": error("Invalid storedAt"),
                        "401": error("Missing or invalid API key"),
                        "403": error("Forbidden"),
                        "404": error("Media item not found"),
                        "413": error("Body too large"),
                        "429": error("Rate limited"),
                        "503": error("API key check unavailable")
                    }
                }
            },
            "/{id}": {
                "get": {
                    "summary": "Retrieve media",
                    "security": [],
                    "parameters": [id_parameter()],
                    "responses": {
                        "200": {"description": "File content", "content": {"application/octet-stream": {"schema": {"type": "string", "format": "binary"}}}},
                        "206": {"description": "Single byte range", "content": {"application/octet-stream": {"schema": {"type": "string", "format": "binary"}}}},
                        "416": error("Unsatisfiable range"),
                        "404": error("Not found")
                    }
                },
                "head": {
                    "summary": "Retrieve full-file metadata without a body",
                    "security": [],
                    "parameters": [id_parameter()],
                    "responses": {
                        "200": {"description": "Full-file metadata headers"},
                        "404": error("Not found")
                    }
                }
            },
            "/{id}/metadata": {
                "get": {
                    "summary": "Get file metadata",
                    "security": [],
                    "parameters": [id_parameter()],
                    "responses": {
                        "200": json_response("File metadata", ref_schema("MetadataResponse")),
                        "404": error("Not found")
                    }
                }
            }
        },
        "components": {
            "securitySchemes": {
                "bearerAuth": {
                    "type": "http",
                    "scheme": "bearer",
                    "bearerFormat": "API Key"
                }
            },
            "schemas": {
                "Error": {
                    "type": "object",
                    "required": ["error"],
                    "properties": {"error": {"type": "string"}}
                },
                "JsonUploadRequest": {
                    "type": "object",
                    "required": ["data"],
                    "properties": {
                        "id": {"type": "string"},
                        "data": {"type": "string", "description": "Base64 bytes with or without a data URL prefix."},
                        "contentType": {"type": "string"},
                        "name": {"type": "string"},
                        "tags": {"oneOf": [{"type": "string"}, {"type": "array", "items": {"type": "string"}}]}
                    }
                },
                "UploadResponse": {
                    "type": "object",
                    "required": ["id", "url", "contentType", "size"],
                    "properties": {
                        "id": {"type": "string"},
                        "url": {"type": "string"},
                        "contentType": {"type": "string"},
                        "size": {"type": "integer"},
                        "tags": {"type": "array", "items": {"type": "string"}}
                    }
                },
                "MediaItem": {
                    "type": "object",
                    "required": ["id", "url", "contentType", "size", "tags", "createdAt"],
                    "properties": {
                        "id": {"type": "string"},
                        "url": {"type": "string"},
                        "contentType": {"type": "string"},
                        "size": {"type": ["integer", "null"]},
                        "tags": {"type": "array", "items": {"type": "string"}},
                        "createdAt": {"type": "string", "format": "date-time"}
                    }
                },
                "MediaPage": {
                    "type": "object",
                    "required": ["items", "nextCursor", "hasMore"],
                    "properties": {
                        "items": {"type": "array", "items": ref_schema("MediaItem")},
                        "nextCursor": {"type": ["string", "null"]},
                        "hasMore": {"type": "boolean"}
                    }
                },
                "LibraryItem": {
                    "type": "object",
                    "required": ["id", "url", "source", "contentType", "size", "tags", "createdAt", "name", "model", "canDelete", "storedAt", "expiresAt"],
                    "properties": {
                        "id": {"type": "string"},
                        "url": {"type": "string"},
                        "source": {"type": "string", "enum": ["uploaded", "generated"]},
                        "contentType": {"type": "string"},
                        "size": {"type": ["integer", "null"]},
                        "tags": {"type": "array", "items": {"type": "string"}},
                        "createdAt": {"type": "string", "format": "date-time"},
                        "name": {"type": ["string", "null"]},
                        "model": {"type": ["string", "null"]},
                        "canDelete": {"type": "boolean"},
                        "storedAt": {"type": "string", "format": "date-time"},
                        "expiresAt": {"type": "string", "format": "date-time"}
                    }
                },
                "LibraryPage": {
                    "type": "object",
                    "required": ["items", "nextCursor", "hasMore"],
                    "properties": {
                        "items": {"type": "array", "items": ref_schema("LibraryItem")},
                        "nextCursor": {"type": ["string", "null"]},
                        "hasMore": {"type": "boolean"}
                    }
                },
                "MetadataResponse": {
                    "type": "object",
                    "required": ["id", "contentType", "size"],
                    "properties": {
                        "id": {"type": "string"},
                        "contentType": {"type": "string"},
                        "size": {"type": "integer"},
                        "uploadedAt": {"type": "string", "format": "date-time"}
                    }
                },
                "DeleteResponse": {
                    "type": "object",
                    "required": ["deleted", "id"],
                    "properties": {"deleted": {"type": "boolean", "enum": [true]}, "id": {"type": "string"}}
                },
                "RemovedResponse": {
                    "type": "object",
                    "required": ["removed", "id"],
                    "properties": {"removed": {"type": "boolean", "enum": [true]}, "id": {"type": "string"}}
                },
                "ExtendRequest": {
                    "type": "object",
                    "required": ["storedAt"],
                    "properties": {"storedAt": {"type": "string", "format": "date-time"}}
                },
                "ExtendResponse": {
                    "type": "object",
                    "required": ["expiresAt"],
                    "properties": {"expiresAt": {"type": "string", "format": "date-time"}}
                }
            }
        }
    })
}
