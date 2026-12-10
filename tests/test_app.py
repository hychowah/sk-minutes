import io
import json
import os
import subprocess
import threading
import time
import urllib.error
import urllib.request

import pytest

from minutes import cli
from minutes.audio import find_ffmpeg
from minutes.diarizer import Turn
from minutes.meetings import MeetingError, Meetings
from minutes.pipeline import SPEAKER_HEADER, transcribe_recording
from minutes.server import make_server

RELAY = "http://127.0.0.1:3250"


class FakeTranscriber:
    def transcribe(self, audio, language):
        return f"said in {language}", []


class FakeDiarizer:
    def diarize(self, audio):
        return [Turn(0.0, 1.0, "SPEAKER_00")]


class BrokenDiarizer:
    def diarize(self, audio):
        raise RuntimeError("no Hugging Face login")


class BrokenTranscriber:
    def transcribe(self, audio, language):
        raise RuntimeError("model exploded")


@pytest.fixture(scope="module")
def audio(tmp_path_factory) -> bytes:
    path = tmp_path_factory.mktemp("audio") / "tone.mp3"
    subprocess.run([find_ffmpeg(), "-v", "error", "-f", "lavfi", "-i", "sine=duration=1", str(path)], check=True)
    return path.read_bytes()


def add(meetings, filename, data, language="auto"):
    return meetings.add(filename, io.BytesIO(data), len(data), language)


def wait_for(meetings, name, status):
    for _ in range(200):
        meeting = next(m for m in meetings.list() if m["name"] == name)
        if meeting["status"] == status:
            return meeting
        time.sleep(0.05)
    raise AssertionError(f"{name} never became {status}: {meeting}")


def test_recording_inside_its_meeting_folder_is_used_in_place(tmp_path, audio):
    (tmp_path / "x").mkdir()
    (tmp_path / "x" / "x.mp3").write_bytes(audio)

    transcribe_recording(tmp_path / "x" / "x.mp3", tmp_path, transcriber=FakeTranscriber())

    assert sorted(p.name for p in tmp_path.iterdir()) == ["x"]
    assert (tmp_path / "x" / "transcript.txt").read_text(encoding="utf-8") == "said in auto"


def test_upload_is_transcribed_and_readable(tmp_path, audio):
    meetings = Meetings(tmp_path, FakeTranscriber(), FakeDiarizer())

    name = add(meetings, "standup.mp3", audio, "yue")

    assert name == "standup"
    assert wait_for(meetings, name, "ready")["documents"] == ["transcript", "speaker_transcript"]
    assert meetings.read(name, "transcript") == "said in yue"
    assert meetings.read(name, "speaker_transcript") == "[SPEAKER_00 | 00:00:00 -> 00:00:01]\nsaid in yue"
    assert (tmp_path / "standup" / "standup.mp3").read_bytes() == audio


def test_taken_and_hostile_names_get_their_own_folders(tmp_path, audio):
    meetings = Meetings(tmp_path, FakeTranscriber(), FakeDiarizer())
    (tmp_path / "standup").mkdir()

    names = [add(meetings, f, audio) for f in ["standup.mp3", "../x.m4a", ".hidden.m4a", "v1.2 sync.m4a", "noext"]]

    assert names == ["standup-2", "x", "hidden", "v1.2 sync", "noext"]
    for name in names:
        wait_for(meetings, name, "ready")
        assert [p.stem for p in (tmp_path / name).iterdir() if p.suffix not in (".txt", ".json")] == [name]
    assert not list(tmp_path.glob(".upload-*"))


def test_read_refuses_unknown_names_and_documents(tmp_path):
    meetings = Meetings(tmp_path, FakeTranscriber(), FakeDiarizer())
    (tmp_path / "a").mkdir()
    (tmp_path / "secret.txt").write_text("no", encoding="utf-8")

    for name, document in [("b", "transcript"), ("../a", "transcript"), ("a", "../secret.txt"), ("a", "summary")]:
        with pytest.raises(MeetingError):
            meetings.read(name, document)


def test_named_speakers_show_in_the_speaker_transcript_only(tmp_path):
    meetings = Meetings(tmp_path, FakeTranscriber(), FakeDiarizer())
    folder = tmp_path / "standup"
    folder.mkdir()
    transcript = "[SPEAKER_00 | 00:00:00 -> 00:00:02]\nhi\n\n[SPEAKER_01 | 00:00:02 -> 00:00:04]\nhello"
    (folder / "speaker_transcript.txt").write_text(transcript, encoding="utf-8")
    (folder / "transcript.txt").write_text("hi hello", encoding="utf-8")
    os.utime(folder, (1_000_000_000, 1_000_000_000))

    def speakers():
        return SPEAKER_HEADER.findall(meetings.read("standup", "speaker_transcript"))

    meetings.name_speaker("standup", "SPEAKER_00", " Leo\n Chan ")
    assert speakers() == ["Leo Chan", "SPEAKER_01"]
    assert (folder / "speaker_transcript.txt").read_text(encoding="utf-8") == transcript
    assert folder.stat().st_mtime == 1_000_000_000
    meetings.name_speaker("standup", "SPEAKER_01", "Leo Chan")
    meetings.name_speaker("standup", "Leo Chan", "Mei")
    assert speakers() == ["Mei", "Mei"]
    meetings.name_speaker("standup", "Mei", "")
    assert speakers() == ["SPEAKER_00", "SPEAKER_01"]
    assert meetings.read("standup", "transcript") == "hi hello"
    (tmp_path / "plain").mkdir()
    for name, speaker in [("standup", "SPEAKER_09"), ("plain", "SPEAKER_00"), ("../standup", "SPEAKER_00")]:
        with pytest.raises(MeetingError):
            meetings.name_speaker(name, speaker, "Leo")


def test_recording_is_the_file_named_after_its_meeting(tmp_path):
    meetings = Meetings(tmp_path, FakeTranscriber(), FakeDiarizer())
    (tmp_path / "transcript").mkdir()
    for file in ["transcript.txt", "transcript.json", "summary.md", "transcript.m4a"]:
        (tmp_path / "transcript" / file).write_text("x", encoding="utf-8")
    (tmp_path / "empty").mkdir()
    (tmp_path / "empty" / "transcript.txt").write_text("x", encoding="utf-8")

    assert meetings.recording("transcript") == tmp_path / "transcript" / "transcript.m4a"
    with pytest.raises(MeetingError, match="no recording"):
        meetings.recording("empty")


def test_failed_transcription_and_cut_off_upload(tmp_path, audio):
    meetings = Meetings(tmp_path, BrokenTranscriber(), FakeDiarizer())

    name = add(meetings, "bad.mp3", audio)
    with pytest.raises(MeetingError, match="cut off"):
        meetings.add("short.mp3", io.BytesIO(audio), len(audio) + 10, "auto")

    class DroppedConnection(io.BytesIO):
        def read(self, size=-1):
            raise ConnectionResetError

    with pytest.raises(ConnectionResetError):
        meetings.add("dropped.mp3", DroppedConnection(), 10, "auto")
    with pytest.raises(MeetingError, match="cut off"):
        meetings.add("😀" * 80 + ".mp3", io.BytesIO(audio), len(audio) + 10, "auto")
    assert len(add(meetings, "😀" * 80 + ".mp3", audio).encode()) <= 200

    assert wait_for(meetings, name, "failed")["error"] == "model exploded"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["bad", "😀" * 50]


def test_failed_speaker_labels_keep_the_transcript(tmp_path, audio):
    meetings = Meetings(tmp_path, FakeTranscriber(), BrokenDiarizer())

    name = add(meetings, "standup.mp3", audio)

    assert wait_for(meetings, name, "failed")["error"] == "no Hugging Face login"
    assert meetings.read(name, "transcript") == "said in auto"


@pytest.fixture
def server(tmp_path):
    server = make_server(Meetings(tmp_path, FakeTranscriber(), FakeDiarizer()), 0, [RELAY])
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()


def request(url, data=None, headers=None):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data, headers or {})) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


def test_server_guards(server):
    assert request(server + "/api/meetings", headers={"Host": "evil.example"})[0] == 421
    upload = server + "/api/meetings?filename=a.mp3&language=auto"
    assert request(upload, b"x")[0] == 403
    assert request(upload, b"x", {"X-Minutes": "1", "Origin": "null"})[0] == 403
    assert request(upload, b"x", {"X-Minutes": "1", "Origin": "http://evil.example"})[0] == 403
    rename = server + "/api/speakers?name=a&speaker=SPEAKER_00&to=Leo"
    assert request(rename, b"")[0] == 403
    assert request(rename, b"", {"X-Minutes": "1", "Origin": "http://evil.example"})[0] == 403
    call = json.dumps({"operation": "meetings.list"}).encode()
    assert request(server + "/_relay/call", call, {"Content-Type": "application/json", "Origin": RELAY})[0] == 403
    assert request(server + "/_relay/call", call, {"Content-Type": "text/plain"})[0] == 415
    assert request(server + "/_relay/view?token=t&parentOrigin=http://evil.example")[0] == 403
    status, headers, _ = request(server + f"/_relay/view?token=t&parentOrigin={RELAY}")
    assert status == 200 and f"frame-ancestors {RELAY}" in headers["Content-Security-Policy"]


def test_upload_then_read_through_page_api_and_relay(server, audio):
    origin = server
    status, _, body = request(
        server + "/api/meetings?filename=team%20sync.mp3&language=zh", audio, {"X-Minutes": "1", "Origin": origin}
    )
    assert (status, json.loads(body)) == (202, {"name": "team sync"})

    def call(operation, arguments):
        body = json.dumps({"operation": operation, "arguments": arguments}).encode()
        status, _, events = request(server + "/_relay/call", body, {"Content-Type": "application/json"})
        assert status == 200
        return json.loads(events)

    for _ in range(200):
        if call("meetings.list", {})["result"]["data"]["meetings"][0]["status"] == "ready":
            break
        time.sleep(0.05)
    result = call("meetings.read", {"name": "team sync"})["result"]["data"]
    assert result["text"] == "said in zh"
    assert result["presentation"] == {"viewId": "meeting", "state": {"name": "team sync", "document": "transcript"}}
    assert call("meetings.read", {"name": "nope"})["type"] == "error"
    assert call("meetings.delete", {})["type"] == "error"
    status, _, body = request(server + "/api/read?name=team%20sync&document=transcript")
    assert json.loads(body) == {"text": "said in zh"}
    rename = server + "/api/speakers?name=team%20sync&speaker=SPEAKER_00&to=Leo"
    assert request(rename, b"", {"X-Minutes": "1", "Origin": origin})[0] == 200
    named = call("meetings.read", {"name": "team sync", "document": "speaker_transcript"})["result"]["data"]["text"]
    assert named.startswith("[Leo | ")
    status, _, body = request(server + "/api/read?name=team%20sync&document=speaker_transcript")
    assert json.loads(body)["text"] == named

    recording = server + "/api/recording?name=team%20sync"
    status, headers, body = request(recording)
    assert (status, body, headers["Content-Type"]) == (200, audio, "audio/mpeg")
    assert headers["Accept-Ranges"] == "bytes" and headers["Cross-Origin-Resource-Policy"] == "same-origin"
    status, headers, body = request(recording, headers={"Range": "bytes=10-19"})
    assert (status, body, headers["Content-Range"]) == (206, audio[10:20], f"bytes 10-19/{len(audio)}")
    assert request(recording, headers={"Range": "bytes=-5"})[2] == audio[-5:]
    assert request(recording, headers={"Range": "bytes=10-"})[:3:2] == (206, audio[10:])
    assert request(recording, headers={"Range": "bytes=0-1,5-6"})[:3:2] == (200, audio)
    assert request(recording, headers={"Range": f"bytes={len(audio)}-"})[0] == 416
    assert request(server + "/api/recording?name=nope")[0] == 400


def test_cli_serve_uses_meetings_dir_and_relay_origins(monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr("minutes.server.serve", lambda *args: calls.append(args))
    monkeypatch.setattr("minutes.meetings.Meetings", lambda root: root)
    monkeypatch.setenv("MINUTES_MEETINGS_DIR", str(tmp_path))
    monkeypatch.setenv("RELAY_ALLOWED_ORIGINS", "http://a:1, http://b:2")

    assert cli.main(["serve", "--port", "4000"]) == 0
    assert calls == [(tmp_path, 4000, ["http://a:1", "http://b:2"])]
