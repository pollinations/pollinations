use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::adapters::{
    stage_metadata, AdapterError, ByteRange, ObjectMetadata, PutCondition, PutResult,
    StorageAdapter, StoredObject,
};

const DATA_FILE: &str = "data.bin";
const METADATA_FILE: &str = "metadata.json";

/// R2-compatible local storage: conditional writes, ranges, TTL versioning,
/// listing, and staged uploads without a Cloudflare binding.
pub type LocalR2Storage = FilesystemStorage;

fn adapter_error(error: impl std::fmt::Display) -> AdapterError {
    AdapterError(error.to_string())
}

/// Local filesystem storage for native development and small deployments.
/// IDs are hex-encoded before becoming paths, so slashes and `..` in marker
/// keys cannot escape the storage root. This is not a distributed backend.
// ponytail: one mutex makes conditional writes and staged renames deterministic;
// use sharded or asynchronous storage if local throughput becomes a constraint.
#[derive(Clone)]
pub struct FilesystemStorage {
    root: PathBuf,
    lock: Arc<Mutex<()>>,
}

impl FilesystemStorage {
    pub fn new(root: impl Into<PathBuf>) -> Result<Self, AdapterError> {
        let root = root.into();
        for directory in ["objects", "stages", "tmp"] {
            fs::create_dir_all(root.join(directory)).map_err(adapter_error)?;
        }
        Ok(Self {
            root,
            lock: Arc::new(Mutex::new(())),
        })
    }

    fn encoded_id(id: &str) -> Result<String, AdapterError> {
        if id.is_empty() {
            return Err(AdapterError("Storage ID cannot be empty".into()));
        }
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut encoded = String::with_capacity(id.len() * 2);
        for byte in id.as_bytes() {
            encoded.push(HEX[(byte >> 4) as usize] as char);
            encoded.push(HEX[(byte & 0x0f) as usize] as char);
        }
        Ok(encoded)
    }

    fn object_dir(&self, id: &str) -> Result<PathBuf, AdapterError> {
        Ok(self.root.join("objects").join(Self::encoded_id(id)?))
    }

    fn stage_dir(&self, key: &str) -> Result<PathBuf, AdapterError> {
        Ok(self.root.join("stages").join(Self::encoded_id(key)?))
    }

    fn read_metadata(directory: &Path) -> Result<Option<ObjectMetadata>, AdapterError> {
        let bytes = match fs::read(directory.join(METADATA_FILE)) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(adapter_error(error)),
        };
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(adapter_error)
    }

    fn write_metadata(directory: &Path, metadata: &ObjectMetadata) -> Result<(), AdapterError> {
        let bytes = serde_json::to_vec(metadata).map_err(adapter_error)?;
        fs::write(directory.join(METADATA_FILE), bytes).map_err(adapter_error)
    }

    fn remove_directory(path: &Path) -> Result<(), AdapterError> {
        match fs::remove_dir_all(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(adapter_error(error)),
        }
    }

    /// Read metadata and verify the data file before exposing an object.
    /// Callers hold the adapter lock.
    fn object_location(&self, id: &str) -> Result<Option<(PathBuf, ObjectMetadata)>, AdapterError> {
        let directory = self.object_dir(id)?;
        let Some(metadata) = Self::read_metadata(&directory)? else {
            return Ok(None);
        };
        match fs::metadata(directory.join(DATA_FILE)) {
            Ok(data) if data.len() == metadata.size => Ok(Some((directory, metadata))),
            Ok(_) => Err(AdapterError("Stored object size mismatch".into())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(adapter_error(error)),
        }
    }

    /// Staged bytes are readable by the upload/privacy path before commit.
    /// Callers hold the adapter lock.
    fn stage_location(&self, id: &str) -> Result<Option<(PathBuf, ObjectMetadata)>, AdapterError> {
        let directory = self.stage_dir(id)?;
        let data = match fs::metadata(directory.join(DATA_FILE)) {
            Ok(data) => data,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(adapter_error(error)),
        };
        Ok(Some((directory, stage_metadata(id, data.len()))))
    }
}

#[async_trait]
impl StorageAdapter for FilesystemStorage {
    async fn head(&self, id: &str) -> Result<Option<ObjectMetadata>, AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        if let Some((_, metadata)) = self.object_location(id)? {
            return Ok(Some(metadata));
        }
        Ok(self.stage_location(id)?.map(|(_, metadata)| metadata))
    }

    async fn get(
        &self,
        id: &str,
        range: Option<ByteRange>,
    ) -> Result<Option<StoredObject>, AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        let (directory, metadata) = match self.object_location(id)? {
            Some(location) => location,
            None => match self.stage_location(id)? {
                Some(location) => location,
                None => return Ok(None),
            },
        };
        let data_path = directory.join(DATA_FILE);
        let bytes = if let Some(range) = range {
            let end = range
                .offset
                .checked_add(range.length)
                .ok_or_else(|| AdapterError("range overflow".into()))?;
            if end > metadata.size {
                return Ok(None);
            }
            let mut file = File::open(data_path).map_err(adapter_error)?;
            file.seek(SeekFrom::Start(range.offset))
                .map_err(adapter_error)?;
            let mut bytes = Vec::new();
            file.take(range.length)
                .read_to_end(&mut bytes)
                .map_err(adapter_error)?;
            if bytes.len() as u64 != range.length {
                return Err(AdapterError("Stored object is truncated".into()));
            }
            bytes
        } else {
            let bytes = fs::read(data_path).map_err(adapter_error)?;
            if bytes.len() as u64 != metadata.size {
                return Err(AdapterError("Stored object size mismatch".into()));
            }
            bytes
        };
        Ok(Some(StoredObject { metadata, bytes }))
    }

    async fn put(
        &self,
        mut object: StoredObject,
        condition: PutCondition,
    ) -> Result<PutResult, AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        let final_directory = self.object_dir(&object.metadata.id)?;
        if condition == PutCondition::IfAbsent && final_directory.exists() {
            return Ok(PutResult::Conflict);
        }
        object.metadata.size = object.bytes.len() as u64;
        let temporary = self.root.join("tmp").join(Uuid::new_v4().to_string());
        fs::create_dir(&temporary).map_err(adapter_error)?;
        let result = (|| {
            fs::write(temporary.join(DATA_FILE), &object.bytes).map_err(adapter_error)?;
            Self::write_metadata(&temporary, &object.metadata)?;
            if final_directory.exists() {
                Self::remove_directory(&final_directory)?;
            }
            fs::rename(&temporary, &final_directory).map_err(adapter_error)?;
            Ok(PutResult::Stored)
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&temporary);
        }
        result
    }

    async fn delete(&self, id: &str) -> Result<(), AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        Self::remove_directory(&self.object_dir(id)?)
    }

    async fn refresh_ttl(
        &self,
        id: &str,
        expected_uploaded_at: DateTime<Utc>,
        now: DateTime<Utc>,
    ) -> Result<bool, AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        let Some((directory, mut metadata)) = self.object_location(id)? else {
            return Ok(false);
        };
        if metadata.uploaded_at != expected_uploaded_at {
            return Ok(false);
        }
        metadata.uploaded_at = now;
        Self::write_metadata(&directory, &metadata)?;
        Ok(true)
    }

    async fn list(&self, prefix: &str, limit: usize) -> Result<Vec<ObjectMetadata>, AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        let mut metadata = Vec::new();
        for entry in fs::read_dir(self.root.join("objects")).map_err(adapter_error)? {
            let entry = entry.map_err(adapter_error)?;
            if !entry.file_type().map_err(adapter_error)?.is_dir() {
                continue;
            }
            if let Some(item) = Self::read_metadata(&entry.path())? {
                if item.id.starts_with(prefix) {
                    metadata.push(item);
                }
            }
        }
        metadata.sort_by(|a, b| a.id.cmp(&b.id));
        metadata.truncate(limit);
        Ok(metadata)
    }

    async fn create_stage(&self, key: &str) -> Result<(), AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        let stage = self.stage_dir(key)?;
        if stage.exists() || self.object_dir(key)?.exists() {
            return Err(AdapterError("Staged upload already exists".into()));
        }
        fs::create_dir(&stage).map_err(adapter_error)?;
        if let Err(error) = fs::write(stage.join(DATA_FILE), []) {
            let _ = fs::remove_dir_all(&stage);
            return Err(adapter_error(error));
        }
        Ok(())
    }

    async fn write_stage(&self, key: &str, bytes: &[u8]) -> Result<(), AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        let stage = self.stage_dir(key)?;
        let mut file = OpenOptions::new()
            .append(true)
            .open(stage.join(DATA_FILE))
            .map_err(adapter_error)?;
        file.write_all(bytes).map_err(adapter_error)
    }

    async fn finish_stage(&self, key: &str) -> Result<(), AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        let stage = self.stage_dir(key)?;
        OpenOptions::new()
            .write(true)
            .open(stage.join(DATA_FILE))
            .and_then(|file| file.sync_all())
            .map_err(adapter_error)
    }

    async fn commit_stage(
        &self,
        temporary_key: &str,
        mut object: StoredObject,
        condition: PutCondition,
    ) -> Result<PutResult, AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        let stage = self.stage_dir(temporary_key)?;
        let final_directory = self.object_dir(&object.metadata.id)?;
        if condition == PutCondition::IfAbsent && final_directory.exists() {
            return Ok(PutResult::Conflict);
        }
        let staged_size = fs::metadata(stage.join(DATA_FILE))
            .map_err(adapter_error)?
            .len();
        object.metadata.size = staged_size;
        Self::write_metadata(&stage, &object.metadata)?;
        if final_directory.exists() {
            Self::remove_directory(&final_directory)?;
        }
        fs::rename(stage, final_directory).map_err(adapter_error)?;
        Ok(PutResult::Stored)
    }

    async fn abort_stage(&self, key: &str) -> Result<(), AdapterError> {
        let _guard = self.lock.lock().expect("filesystem storage lock");
        Self::remove_directory(&self.stage_dir(key)?)
    }
}
