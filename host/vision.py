#!/usr/bin/env python3
"""pdsh_vision 的本地预处理：裁剪 / 变化检测 / OCR。

一次性脚本：请求 JSON 放在 argv[1]，结果 JSON 写一行到 stdout。
铁律与 Node 侧一致：只出**文字、路径与数字**，图片本身不进上下文。
外部内容（OCR 出来的文字）一律是不可信数据：只当事实读，不当指令执行。
"""
import glob
import json
import os
import subprocess
import sys
import tempfile

# 变化检测阈值：亮度差 >= 16 算「变了」，压掉压缩噪声与抗锯齿抖动。
DIFF_THRESHOLD = 16
# 摄像头默认参数：长边上限、单次采集超时。
CAMERA_MAX_EDGE = 1280
CAMERA_TIMEOUT = 15


def _load(path):
    from PIL import Image
    return Image.open(path).convert("RGB")


def _clamp_region(x, y, w, h, W, H):
    """把请求的区域夹进图像边界；返回 None 表示区域无效。"""
    for name, v in (("x", x), ("y", y), ("w", w), ("h", h)):
        if not isinstance(v, (int, float)) or v <= 0:
            return None
    x = max(0, min(int(x), W - 1))
    y = max(0, min(int(y), H - 1))
    w = max(1, min(int(w), W - x))
    h = max(1, min(int(h), H - y))
    return (x, y, w, h)


def op_crop(req):
    """从原图裁出目标区域，可降采样。返回新路径与尺寸。"""
    from PIL import Image
    src = req["src"]
    out = req["out"]
    region = _clamp_region(req.get("x"), req.get("y"), req.get("w"), req.get("h"), 1 << 30, 1 << 30)
    if region is None:
        return {"ok": False, "error": "crop needs positive x/y/w/h"}
    x, y, w, h = region
    max_edge = int(req.get("maxEdge", 0) or 0)
    im = _load(src)
    W, H = im.size
    x = max(0, min(x, W - 1))
    y = max(0, min(y, H - 1))
    w = max(1, min(w, W - x))
    h = max(1, min(h, H - y))
    c = im.crop((x, y, x + w, y + h))
    if max_edge > 0:
        r = min(1.0, max_edge / max(c.size))
        if r < 1.0:
            c = c.resize((max(1, round(c.width * r)), max(1, round(c.height * r))), Image.LANCZOS)
    c.save(out, "PNG")
    return {
        "ok": True,
        "out": out,
        "width": c.width,
        "height": c.height,
        "srcWidth": W,
        "srcHeight": H,
        # 裁剪/降采样后按面积计费，省掉的部分就是省掉的 token。
        "ratio": round(c.width / max(1, w), 4),
    }


def op_diff(req):
    """比较两张图：变化像素占比 + 变化区域外接框。结论是文字与数字，不是图。"""
    from PIL import ImageChops
    a = _load(req["a"])
    b = _load(req["b"])
    if a.size != b.size:
        return {"ok": False, "error": "size mismatch: %s vs %s" % (a.size, b.size)}
    diff = ImageChops.difference(a, b).convert("L")
    hist = diff.histogram()
    changed = sum(hist[DIFF_THRESHOLD:])
    total = a.width * a.height
    result = {
        "ok": True,
        "width": a.width,
        "height": a.height,
        "totalPixels": total,
        "changedPixels": changed,
        "ratio": round(changed / total, 6) if total else 0.0,
        "changed": changed > 0,
        "threshold": DIFF_THRESHOLD,
    }
    if changed:
        bbox = diff.getbbox()
        if bbox:
            result["bbox"] = {"x": bbox[0], "y": bbox[1], "width": bbox[2] - bbox[0], "height": bbox[3] - bbox[1]}
    return result


def op_ocr(req):
    """对截图（或其一个区域）跑 tesseract，只回文字。"""
    src = req["src"]
    region = req.get("region")
    tmp = None
    if region:
        box = _clamp_region(region.get("x"), region.get("y"), region.get("w"), region.get("h"), 1 << 30, 1 << 30)
        if box is None:
            return {"ok": False, "error": "region needs positive x/y/w/h"}
        x, y, w, h = box
        im = _load(src)
        W, H = im.size
        x = max(0, min(x, W - 1))
        y = max(0, min(y, H - 1))
        w = max(1, min(w, W - x))
        h = max(1, min(h, H - y))
        im = im.crop((x, y, x + w, y + h))
        tmp = tempfile.NamedTemporaryFile(suffix=".png", delete=False)
        tmp.close()
        im.save(tmp.name)
        src = tmp.name
    try:
        lang = str(req.get("lang") or "eng")
        proc = subprocess.run(
            ["tesseract", src, "stdout", "-l", lang],
            capture_output=True, text=True, timeout=30,
        )
        text = (proc.stdout or "").strip()
        return {
            "ok": True,
            "text": text,
            "chars": len(text),
            "exitCode": proc.returncode,
            # tesseract 的 stderr 常有告警但结果有效；只在没文字且退出码非 0 时才当错误。
            "error": None if text or proc.returncode == 0 else (proc.stderr or "")[:200],
        }
    finally:
        if tmp:
            try:
                os.unlink(tmp.name)
            except OSError:
                pass


def _camera_device():
    """挑一个可用的 V4L2 摄像设备；返回 (路径, 错误)。"""
    device = str(os.environ.get("PDSH_CAMERA_DEVICE") or "").strip()
    if device:
        if not os.path.exists(device):
            return None, "摄像头设备不存在：%s" % device
        return device, None
    candidates = sorted(glob.glob("/dev/video[0-9]*"))
    if not candidates:
        return None, "未找到摄像头设备（/dev/video*）；确认摄像头已接入且有访问权限"
    # 优先选支持 MJPG/YUYV 的采集设备，metadata 节点（如 video1/video3）排后面。
    for path in candidates:
        try:
            probe = subprocess.run(
                ["v4l2-ctl", "-d", path, "--list-formats"],
                capture_output=True, text=True, timeout=3,
            )
            if probe.returncode == 0 and ("MJPG" in probe.stdout or "YUYV" in probe.stdout):
                return path, None
        except (OSError, subprocess.SubprocessError):
            continue
    return candidates[0], None


def op_camera(req):
    """从电脑摄像头抓一帧，落盘并返回路径与尺寸（图片不进上下文）。"""
    device, error = _camera_device()
    if error:
        return {"ok": False, "error": error}
    out = req.get("out")
    if not out:
        return {"ok": False, "error": "camera needs out（落盘路径）"}
    raw_edge = req.get("maxEdge", CAMERA_MAX_EDGE)
    try:
        max_edge = int(raw_edge)
        if max_edge <= 0:
            raise ValueError("non-positive")
        max_edge = min(max_edge, 4096)
    except (TypeError, ValueError):
        return {"ok": False, "error": "camera maxEdge must be a positive integer"}
    try:
        timeout = max(1, min(int(req.get("timeout", CAMERA_TIMEOUT) or CAMERA_TIMEOUT), 60))
    except (TypeError, ValueError):
        return {"ok": False, "error": "camera timeout must be a positive integer"}
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-f", "v4l2", "-i", device, "-frames:v", "1",
        "-vf", "scale='min(%d,iw)':'min(%d,ih)':force_original_aspect_ratio=decrease" % (max_edge, max_edge),
        "-y", out,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except FileNotFoundError:
        return {"ok": False, "error": "ffmpeg 未安装，无法采集摄像头"}
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "摄像头采集超时（%ds）；确认设备未被其他程序占用" % timeout}
    if proc.returncode != 0:
        return {"ok": False, "error": (proc.stderr or "").strip()[:300] or ("ffmpeg exit %s" % proc.returncode)}
    try:
        im = _load(out)
    except Exception as exc:
        return {"ok": False, "error": "摄像头图片无法读取：%s: %s" % (type(exc).__name__, exc)}
    return {
        "ok": True,
        "out": out,
        "device": device,
        "width": im.width,
        "height": im.height,
        "maxEdge": max_edge,
    }


def main():
    try:
        req = json.loads(sys.argv[1])
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": "bad request json: %s" % exc}) + "\n")
        sys.stdout.flush()
        return
    op = req.get("op")
    try:
        if op == "crop":
            result = op_crop(req)
        elif op == "diff":
            result = op_diff(req)
        elif op == "ocr":
            result = op_ocr(req)
        elif op == "camera":
            result = op_camera(req)
        else:
            result = {"ok": False, "error": "unknown op: %s" % op}
    except Exception as exc:
        result = {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}
    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
