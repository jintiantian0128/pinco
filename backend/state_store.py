"""Persistence adapters for Pinco's small-beta state.

The JSON adapter is intentionally development-only. Cloud deployments should use
one of the durable database stores so container restarts do not silently erase
user progress.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import threading
from abc import ABC, abstractmethod
from copy import deepcopy
from typing import Any, Callable, Dict, Optional


State = Dict[str, Any]


class StateStore(ABC):
    backend_name = "unknown"
    durable = False

    @abstractmethod
    def load(self) -> State:
        raise NotImplementedError

    @abstractmethod
    def save(self, state: State) -> None:
        raise NotImplementedError

    def health(self) -> Dict[str, Any]:
        return {
            "backend": self.backend_name,
            "durable": self.durable,
            "online": True,
            "detail": "状态仓库可用",
        }

    def reserve_monthly_usage(self, key: str, limit: int) -> Dict[str, Any]:
        """Atomically reserve one billable operation or fail closed."""
        raise RuntimeError("当前状态仓库不支持跨实例的原子用量限制")

    def start_chat_task(self, task: Dict[str, Any]) -> Dict[str, Any]:
        raise NotImplementedError("当前状态仓库不支持对话任务持久化")

    def update_chat_task(self, task_id: str, user_id: str, updates: Dict[str, Any]) -> None:
        raise NotImplementedError("当前状态仓库不支持对话任务持久化")

    def get_chat_task(self, task_id: str, user_id: str) -> Optional[Dict[str, Any]]:
        raise NotImplementedError("当前状态仓库不支持对话任务持久化")


class JsonFileStateStore(StateStore):
    backend_name = "file"
    durable = False

    def __init__(self, file_path: str, default_factory: Callable[[], State]):
        self.file_path = file_path
        self.default_factory = default_factory
        self.chat_task_path = f"{file_path}.chat_tasks.json"
        self.chat_task_lock = threading.Lock()

    def _load_chat_tasks(self) -> Dict[str, Dict[str, Any]]:
        if not os.path.exists(self.chat_task_path):
            return {}
        with open(self.chat_task_path, "r", encoding="utf-8") as file:
            return json.load(file)

    def _save_chat_tasks(self, tasks: Dict[str, Dict[str, Any]]) -> None:
        directory = os.path.dirname(self.chat_task_path)
        os.makedirs(directory, exist_ok=True)
        fd, temp_path = tempfile.mkstemp(prefix="pinco-chat-tasks-", suffix=".json", dir=directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as file:
                json.dump(tasks, file, ensure_ascii=False, separators=(",", ":"))
                file.flush()
                os.fsync(file.fileno())
            os.replace(temp_path, self.chat_task_path)
        finally:
            if os.path.exists(temp_path):
                os.unlink(temp_path)

    def start_chat_task(self, task: Dict[str, Any]) -> Dict[str, Any]:
        with self.chat_task_lock:
            tasks = self._load_chat_tasks()
            existing = next((item for item in tasks.values() if item.get("user_id") == task.get("user_id") and item.get("request_id") == task.get("request_id")), None)
            if existing:
                if existing.get("fingerprint") != task.get("fingerprint"):
                    return {"conflict": True, "task": existing, "started": False}
                started = existing.get("status") in {"failed", "interrupted"}
                if started:
                    existing.update({**task, "task_id": existing["task_id"], "status": "queued", "content": "", "result": None, "error": None})
                    tasks[existing["task_id"]] = existing
                    self._save_chat_tasks(tasks)
                return {"conflict": False, "task": existing, "started": started}
            tasks[task["task_id"]] = dict(task)
            self._save_chat_tasks(tasks)
            return {"conflict": False, "task": task, "started": True}

    def update_chat_task(self, task_id: str, user_id: str, updates: Dict[str, Any]) -> None:
        with self.chat_task_lock:
            tasks = self._load_chat_tasks()
            task = tasks.get(task_id)
            if task and task.get("user_id") == user_id:
                task.update(updates)
                tasks[task_id] = task
                self._save_chat_tasks(tasks)

    def get_chat_task(self, task_id: str, user_id: str) -> Optional[Dict[str, Any]]:
        with self.chat_task_lock:
            task = self._load_chat_tasks().get(task_id)
            return dict(task) if task and task.get("user_id") == user_id else None

    def load(self) -> State:
        os.makedirs(os.path.dirname(self.file_path), exist_ok=True)
        if not os.path.exists(self.file_path):
            return deepcopy(self.default_factory())
        with open(self.file_path, "r", encoding="utf-8") as file:
            return json.load(file)

    def save(self, state: State) -> None:
        directory = os.path.dirname(self.file_path)
        os.makedirs(directory, exist_ok=True)
        fd, temp_path = tempfile.mkstemp(prefix="pinco-state-", suffix=".json", dir=directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as file:
                json.dump(state, file, ensure_ascii=False, indent=2)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temp_path, self.file_path)
        finally:
            if os.path.exists(temp_path):
                os.unlink(temp_path)

    def health(self) -> Dict[str, Any]:
        return {
            "backend": self.backend_name,
            "durable": False,
            "online": True,
            "detail": "仅保存在容器文件中；适合本地开发，不支持云端重启持久化",
        }


class MongoStateStore(StateStore):
    backend_name = "mongodb"
    durable = True

    def __init__(
        self,
        uri: str,
        database: str,
        collection: str,
        default_factory: Callable[[], State],
    ):
        try:
            from pymongo import MongoClient
        except ImportError as error:  # pragma: no cover - depends on deployment image
            raise RuntimeError("已选择 MongoDB 状态仓库，但 pymongo 未安装") from error

        self.default_factory = default_factory
        self.client = MongoClient(uri, serverSelectionTimeoutMS=5000, connectTimeoutMS=5000)
        self.collection = self.client[database][collection]
        self.chat_tasks = self.client[database][f"{collection}_chat_tasks"]
        self.chat_tasks.create_index([("user_id", 1), ("request_id", 1)], unique=True)

    def start_chat_task(self, task: Dict[str, Any]) -> Dict[str, Any]:
        from pymongo import ReturnDocument
        from pymongo.errors import DuplicateKeyError

        query = {"user_id": task["user_id"], "request_id": task["request_id"]}
        try:
            self.chat_tasks.insert_one(dict(task))
            return {"conflict": False, "task": task, "started": True}
        except DuplicateKeyError:
            existing = self.chat_tasks.find_one(query)
        if not existing:
            return {"conflict": False, "task": task, "started": False}
        if existing.get("fingerprint") != task.get("fingerprint"):
            return {"conflict": True, "task": existing, "started": False}
        if existing.get("status") in {"failed", "interrupted"}:
            updated = self.chat_tasks.find_one_and_update(
                {**query, "status": existing.get("status")},
                {"$set": {**task, "task_id": existing["task_id"], "status": "queued", "content": "", "result": None, "error": None}},
                return_document=ReturnDocument.AFTER,
            )
            return {"conflict": False, "task": updated or existing, "started": updated is not None}
        return {"conflict": False, "task": existing, "started": False}

    def update_chat_task(self, task_id: str, user_id: str, updates: Dict[str, Any]) -> None:
        self.chat_tasks.update_one({"task_id": task_id, "user_id": user_id}, {"$set": updates})

    def get_chat_task(self, task_id: str, user_id: str) -> Optional[Dict[str, Any]]:
        task = self.chat_tasks.find_one({"task_id": task_id, "user_id": user_id}, {"_id": 0})
        return task

    def load(self) -> State:
        document = self.collection.find_one({"_id": "pinco_state"})
        if not document:
            return deepcopy(self.default_factory())
        document.pop("_id", None)
        return document

    def save(self, state: State) -> None:
        document = deepcopy(state)
        document["_id"] = "pinco_state"
        self.collection.replace_one({"_id": "pinco_state"}, document, upsert=True)

    def reserve_monthly_usage(self, key: str, limit: int) -> Dict[str, Any]:
        from pymongo import ReturnDocument
        from pymongo.errors import DuplicateKeyError

        usage = self.collection.database.get_collection(f"{self.collection.name}_usage")
        try:
            usage.update_one({"_id": key}, {"$setOnInsert": {"count": 0}}, upsert=True)
        except DuplicateKeyError:
            # Another CloudRun instance may have initialized the month first.
            pass
        reserved = usage.find_one_and_update(
            {"_id": key, "count": {"$lt": limit}},
            {"$inc": {"count": 1}},
            return_document=ReturnDocument.AFTER,
        )
        current = usage.find_one({"_id": key}, {"count": 1}) or {"count": 0}
        return {"reserved": reserved is not None, "used": int(current.get("count") or 0), "limit": limit}

    def health(self) -> Dict[str, Any]:
        try:
            self.client.admin.command("ping")
            return {
                "backend": self.backend_name,
                "durable": True,
                "online": True,
                "detail": "MongoDB 持久化连接正常",
            }
        except Exception as error:
            return {
                "backend": self.backend_name,
                "durable": True,
                "online": False,
                "detail": f"MongoDB 连接失败：{type(error).__name__}",
            }


class MySQLStateStore(StateStore):
    """Durable store backed by the MySQL bundled with WeChat Cloud Hosting.

    Pinco's beta state is currently one JSON document. Keeping that document in
    a single row preserves the existing state contract while moving it off the
    container filesystem. The table is created automatically; the database is
    created automatically only when the configured account has permission.
    """

    backend_name = "mysql"
    durable = True

    def __init__(
        self,
        address: str,
        username: str,
        password: str,
        database: str,
        table: str,
        default_factory: Callable[[], State],
    ):
        try:
            import pymysql
        except ImportError as error:  # pragma: no cover - depends on deployment image
            raise RuntimeError("已选择 MySQL 状态仓库，但 PyMySQL 未安装") from error

        self.pymysql = pymysql
        self.host, self.port = self._parse_address(address)
        self.username = username
        self.password = password
        self.database = self._validated_identifier(database, "MYSQL_DATABASE")
        self.table = self._validated_identifier(table, "MYSQL_STATE_TABLE")
        self.usage_table = self._validated_identifier(f"{self.table}_usage", "MYSQL_STATE_TABLE")
        self.chat_tasks_table = self._validated_identifier(f"{self.table}_chat_tasks", "MYSQL_STATE_TABLE")
        self.articles_table = self._validated_identifier(f"{self.table}_articles", "MYSQL_STATE_TABLE")
        self.default_factory = default_factory
        self._ensure_schema()

    @staticmethod
    def _parse_address(address: str) -> tuple[str, int]:
        host, separator, port_text = address.strip().rpartition(":")
        if not separator or not host or not port_text.isdigit():
            raise RuntimeError("MYSQL_ADDRESS 必须是 host:port 格式")
        port = int(port_text)
        if port < 1 or port > 65535:
            raise RuntimeError("MYSQL_ADDRESS 端口无效")
        return host, port

    @staticmethod
    def _validated_identifier(value: str, label: str) -> str:
        normalized = value.strip()
        if not re.fullmatch(r"[A-Za-z0-9_]+", normalized):
            raise RuntimeError(f"{label} 只能包含字母、数字和下划线")
        return normalized

    def _connect(self, *, with_database: bool = True):
        kwargs = {
            "host": self.host,
            "port": self.port,
            "user": self.username,
            "password": self.password,
            "charset": "utf8mb4",
            "connect_timeout": 5,
            "read_timeout": 10,
            "write_timeout": 10,
            "autocommit": False,
        }
        if with_database:
            kwargs["database"] = self.database
        return self.pymysql.connect(**kwargs)

    def _ensure_schema(self) -> None:
        try:
            connection = self._connect()
        except self.pymysql.err.OperationalError as error:
            if not error.args or error.args[0] != 1049:
                raise
            # The bundled Cloud Hosting account is commonly an administrator on
            # first setup. If it is not, the operator can create the database in
            # the console and grant the application account access, then retry.
            connection = self._connect(with_database=False)
            try:
                with connection.cursor() as cursor:
                    cursor.execute(
                        f"CREATE DATABASE IF NOT EXISTS `{self.database}` "
                        "CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
                    )
                connection.commit()
            finally:
                connection.close()
            connection = self._connect()

        try:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"""
                    CREATE TABLE IF NOT EXISTS `{self.table}` (
                        state_key VARCHAR(64) NOT NULL PRIMARY KEY,
                        state_json LONGTEXT NOT NULL,
                        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                            ON UPDATE CURRENT_TIMESTAMP
                    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
                    """
                )
                cursor.execute(
                    f"""
                    CREATE TABLE IF NOT EXISTS `{self.chat_tasks_table}` (
                        task_id VARCHAR(80) NOT NULL PRIMARY KEY,
                        user_id VARCHAR(128) NOT NULL,
                        request_id VARCHAR(80) NOT NULL,
                        fingerprint CHAR(64) NOT NULL,
                        status VARCHAR(24) NOT NULL,
                        content LONGTEXT NOT NULL,
                        result_json LONGTEXT NULL,
                        error_json TEXT NULL,
                        created_at_epoch DOUBLE NOT NULL,
                        updated_at_epoch DOUBLE NOT NULL,
                        UNIQUE KEY user_request (user_id, request_id)
                    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
                    """
                )
                cursor.execute(
                    f"""
                    CREATE TABLE IF NOT EXISTS `{self.articles_table}` (
                        catalog_id INT NOT NULL PRIMARY KEY,
                        catalog_json LONGTEXT NOT NULL
                    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
                    """
                )
                cursor.execute(
                    f"""
                    CREATE TABLE IF NOT EXISTS `{self.usage_table}` (
                        usage_key VARCHAR(64) NOT NULL PRIMARY KEY,
                        usage_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
                        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                            ON UPDATE CURRENT_TIMESTAMP
                    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
                    """
                )
            connection.commit()
        finally:
            connection.close()

    def load(self) -> State:
        connection = self._connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"SELECT state_json FROM `{self.table}` WHERE state_key=%s",
                    ("pinco_state",),
                )
                row = cursor.fetchone()
        finally:
            connection.close()
        if not row:
            return deepcopy(self.default_factory())
        return json.loads(row[0])

    def save(self, state: State) -> None:
        payload = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
        connection = self._connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"""
                    INSERT INTO `{self.table}` (state_key, state_json)
                    VALUES (%s, %s)
                    ON DUPLICATE KEY UPDATE state_json=VALUES(state_json)
                    """,
                    ("pinco_state", payload),
                )
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def market_transaction(self, operation, version, migrate, write=False):
        """Keep jobs outside the user state blob and serialize writers across instances."""
        connection = self._connect()
        try:
            with connection.cursor() as cursor:
                key = ("pinco_market",)
                query = f"SELECT state_json FROM `{self.table}` WHERE state_key=%s"
                # Writers need a current locking read, not a full unlocked copy
                # of the entire index followed by a second read of that same row.
                cursor.execute(query + (" FOR UPDATE" if write else ""), key)
                row = cursor.fetchone()
                state = json.loads(row[0]) if row else {}
                if write or state.get("market_version") != version:
                    if not row:
                        cursor.execute(f"INSERT IGNORE INTO `{self.table}` (state_key,state_json) VALUES (%s,%s)",
                                       (*key, "{}"))
                    if not row or not write:
                        cursor.execute(query + " FOR UPDATE", key)
                        row = cursor.fetchone()
                        state = json.loads(row[0])
                    if state.get("market_version") != version:
                        if "market_history" not in state:
                            cursor.execute(query, ("pinco_state",))
                            legacy = cursor.fetchone()
                            if legacy:
                                previous = json.loads(legacy[0])
                                state.update({k: previous[k] for k in ("market_index", "market_history") if k in previous})
                        migrate(state)
                    result = operation(state["market_history"])
                    payload = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
                    # A lost receipt can result in an identical replay.
                    if payload != row[0]:
                        cursor.execute(f"UPDATE `{self.table}` SET state_json=%s WHERE state_key=%s", (payload, *key))
                else:
                    result = operation(state["market_history"])
            connection.commit()
            return result
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def reserve_monthly_usage(self, key: str, limit: int) -> Dict[str, Any]:
        connection = self._connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"INSERT IGNORE INTO `{self.usage_table}` (usage_key, usage_count) VALUES (%s, 0)",
                    (key,),
                )
                cursor.execute(
                    f"UPDATE `{self.usage_table}` SET usage_count=usage_count+1 "
                    "WHERE usage_key=%s AND usage_count < %s",
                    (key, limit),
                )
                reserved = cursor.rowcount == 1
                cursor.execute(
                    f"SELECT usage_count FROM `{self.usage_table}` WHERE usage_key=%s",
                    (key,),
                )
                row = cursor.fetchone()
                used = int(row[0]) if row else 0
            connection.commit()
            return {"reserved": reserved, "used": used, "limit": limit}
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    @staticmethod
    def _decode_chat_task(row) -> Optional[Dict[str, Any]]:
        if not row:
            return None
        return {
            "task_id": row[0], "user_id": row[1], "request_id": row[2],
            "fingerprint": row[3], "status": row[4], "content": row[5] or "",
            "result": json.loads(row[6]) if row[6] else None,
            "error": json.loads(row[7]) if row[7] else None,
            "created_at_epoch": float(row[8]), "updated_at_epoch": float(row[9]),
        }

    def start_chat_task(self, task: Dict[str, Any]) -> Dict[str, Any]:
        connection = self._connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"INSERT IGNORE INTO `{self.chat_tasks_table}` "
                    "(task_id,user_id,request_id,fingerprint,status,content,result_json,error_json,created_at_epoch,updated_at_epoch) "
                    "VALUES (%s,%s,%s,%s,%s,%s,NULL,NULL,%s,%s)",
                    (task["task_id"], task["user_id"], task["request_id"], task["fingerprint"], task["status"], task.get("content", ""), task["created_at_epoch"], task["updated_at_epoch"]),
                )
                inserted = cursor.rowcount == 1
                if inserted:
                    connection.commit()
                    return {"conflict": False, "task": task, "started": True}
                cursor.execute(
                    f"SELECT task_id,user_id,request_id,fingerprint,status,content,result_json,error_json,created_at_epoch,updated_at_epoch "
                    f"FROM `{self.chat_tasks_table}` WHERE user_id=%s AND request_id=%s FOR UPDATE",
                    (task["user_id"], task["request_id"]),
                )
                existing = self._decode_chat_task(cursor.fetchone())
                if not existing:
                    connection.commit()
                    return {"conflict": False, "task": task, "started": False}
                if existing.get("fingerprint") != task.get("fingerprint"):
                    connection.commit()
                    return {"conflict": True, "task": existing, "started": False}
                started = False
                if existing.get("status") in {"failed", "interrupted"}:
                    cursor.execute(
                        f"UPDATE `{self.chat_tasks_table}` SET status='queued',content='',result_json=NULL,error_json=NULL,updated_at_epoch=%s "
                        "WHERE task_id=%s AND status IN ('failed','interrupted')",
                        (task["updated_at_epoch"], existing["task_id"]),
                    )
                    started = cursor.rowcount == 1
                    if started:
                        existing.update({**task, "task_id": existing["task_id"], "status": "queued", "content": "", "result": None, "error": None})
                connection.commit()
                return {"conflict": False, "task": existing, "started": started}
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def update_chat_task(self, task_id: str, user_id: str, updates: Dict[str, Any]) -> None:
        allowed = {"status", "content", "result", "error", "updated_at_epoch"}
        values = {key: value for key, value in updates.items() if key in allowed}
        if not values:
            return
        columns = []
        params = []
        for key, value in values.items():
            column = {"result": "result_json", "error": "error_json"}.get(key, key)
            columns.append(f"`{column}`=%s")
            params.append(json.dumps(value, ensure_ascii=False) if key in {"result", "error"} and value is not None else value)
        params.extend([task_id, user_id])
        connection = self._connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"UPDATE `{self.chat_tasks_table}` SET {','.join(columns)} WHERE task_id=%s AND user_id=%s",
                    params,
                )
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def get_chat_task(self, task_id: str, user_id: str) -> Optional[Dict[str, Any]]:
        connection = self._connect()
        try:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"SELECT task_id,user_id,request_id,fingerprint,status,content,result_json,error_json,created_at_epoch,updated_at_epoch "
                    f"FROM `{self.chat_tasks_table}` WHERE task_id=%s AND user_id=%s",
                    (task_id, user_id),
                )
                return self._decode_chat_task(cursor.fetchone())
        finally:
            connection.close()

    def health(self) -> Dict[str, Any]:
        try:
            connection = self._connect()
            try:
                with connection.cursor() as cursor:
                    cursor.execute("SELECT 1")
                    cursor.fetchone()
            finally:
                connection.close()
            return {
                "backend": self.backend_name,
                "durable": True,
                "online": True,
                "detail": "微信云托管 MySQL 持久化连接正常",
            }
        except Exception as error:
            return {
                "backend": self.backend_name,
                "durable": True,
                "online": False,
                "detail": f"MySQL 连接失败：{type(error).__name__}",
            }


def create_state_store(
    *,
    backend: str,
    file_path: str,
    default_factory: Callable[[], State],
    mongo_uri: Optional[str] = None,
    mongo_database: str = "pinco",
    mongo_collection: str = "app_state",
    mysql_address: Optional[str] = None,
    mysql_username: Optional[str] = None,
    mysql_password: Optional[str] = None,
    mysql_database: str = "pinco",
    mysql_table: str = "pinco_state",
) -> StateStore:
    normalized = backend.strip().lower()
    if normalized == "mongodb":
        if not mongo_uri:
            raise RuntimeError("PINCO_STATE_BACKEND=mongodb 时必须配置 MONGODB_URI")
        return MongoStateStore(mongo_uri, mongo_database, mongo_collection, default_factory)
    if normalized == "mysql":
        missing = [
            name
            for name, value in {
                "MYSQL_ADDRESS": mysql_address,
                "MYSQL_USERNAME": mysql_username,
                "MYSQL_PASSWORD": mysql_password,
            }.items()
            if not value
        ]
        if missing:
            raise RuntimeError(
                "PINCO_STATE_BACKEND=mysql 时缺少环境变量：" + "、".join(missing)
            )
        return MySQLStateStore(
            mysql_address,
            mysql_username,
            mysql_password,
            mysql_database,
            mysql_table,
            default_factory,
        )
    if normalized != "file":
        raise RuntimeError(f"不支持的 PINCO_STATE_BACKEND：{backend}")
    return JsonFileStateStore(file_path, default_factory)
