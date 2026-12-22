"""墨渠 MoChannel 的图片文字识别脚本：用 PaddleOCR 读出图片里的文字，结果以 JSON 写到标准输出。

用法：python ocr_images.py --output json 图片1 图片2 ...
输出：[{"file": "图片1", "lines": [{"text": "...", "score": 0.98}], "error": null}, ...]
内容完全相同的图片只识别一次，后面的以 "duplicate_of" 指向第一张；超出时间预算的图片在 error 里如实说明。
PaddleOCR 自己的日志一律写到标准错误，不混进结果。一张图失败不影响其他图。

PaddleOCR 和它的模型随墨渠安装包一起提供（环境变量 PADDLE_PDX_CACHE_HOME 指向模型目录）。
启动前先确认模型都在：不在就如实报错，不联网下载。

兼容 PaddleOCR 3.x（predict）与 2.x（ocr）两种调用方式。
"""

import argparse
import json
import os
import sys
import time

# PaddleOCR 3.8 默认会用到的五个模型（版本固定在 requirements.txt 里，所以名称是确定的）。
REQUIRED_MODELS = (
    "PP-OCRv6_medium_det",
    "PP-OCRv6_medium_rec",
    "PP-LCNet_x1_0_doc_ori",
    "PP-LCNet_x1_0_textline_ori",
    "UVDoc",
)


def _missing_models():
    """随程序带的模型缺了哪些；没有指定模型目录（自己装的工具）时不检查，返回空。"""
    home = os.environ.get("PADDLE_PDX_CACHE_HOME", "").strip()
    if not home:
        return []
    root = os.path.join(home, "official_models")
    missing = [name for name in REQUIRED_MODELS if not os.path.isdir(os.path.join(root, name)) or not os.listdir(os.path.join(root, name))]
    return missing


def _box_center(box):
    xs = [float(point[0]) for point in box]
    ys = [float(point[1]) for point in box]
    return sum(xs) / len(xs), sum(ys) / len(ys), min(ys), max(ys)


def _sort_lines(lines):
    """按阅读顺序排列：先按行分组（纵向位置相近的算同一行），行内按从左到右。"""
    if not lines:
        return []
    heights = sorted(item["height"] for item in lines)
    tolerance = max(heights[len(heights) // 2] * 0.6, 8.0)
    rows = []
    for item in sorted(lines, key=lambda value: value["top"]):
        for row in rows:
            if abs(row[0]["center_y"] - item["center_y"]) <= tolerance:
                row.append(item)
                break
        else:
            rows.append([item])
    ordered = []
    for row in rows:
        ordered.extend(sorted(row, key=lambda value: value["left"]))
    return ordered


def _lines_from_result(result):
    """把一页的识别结果整理成 [{text, score, left, top, center_y, height}]。"""
    lines = []
    if isinstance(result, dict):
        texts = list(result.get("rec_texts") or [])
        scores = list(result.get("rec_scores") or [])
        polys = list(result.get("rec_polys") or result.get("dt_polys") or [])
    else:
        # 2.x：[[box, (text, score)], ...]
        texts = [item[1][0] for item in result if item and item[1]]
        scores = [item[1][1] for item in result if item and item[1]]
        polys = [item[0] for item in result if item and item[0]]
    for index, text in enumerate(texts):
        score = float(scores[index]) if index < len(scores) else 0.0
        box = polys[index] if index < len(polys) else None
        left = top = center_y = height = 0.0
        if box is not None and len(box) >= 2:
            center_x, center_y, top, bottom = _box_center(box)
            left = center_x
            height = max(bottom - top, 1.0)
        lines.append({"text": str(text).strip(), "score": score, "left": left, "top": top, "center_y": center_y, "height": height})
    return [item for item in lines if item["text"]]


def _fingerprint(file):
    """文件内容的指纹（同一张图以不同地址出现两次时只识别一次）。"""
    import hashlib
    with open(file, "rb") as handle:
        return hashlib.sha256(handle.read()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description="墨渠图片文字识别")
    parser.add_argument("--output", default="json", choices=["json"])
    parser.add_argument("--time-budget", type=int, default=240, help="整批识别的时间预算（秒）；超出后剩下的图片不再识别，如实标记")
    parser.add_argument("images", nargs="+")
    args = parser.parse_args()
    started = time.time()
    # 结果里有中文：固定用 UTF-8 输出，不随系统的区域设置变化。
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

    missing = _missing_models()
    if missing:
        print(json.dumps([{"file": None, "lines": [], "error": "图片文字识别模型没有随程序带上：" + "、".join(missing)}], ensure_ascii=False))
        return 2

    try:
        from paddleocr import PaddleOCR
    except Exception as error:  # noqa: BLE001 - 原因原样交给调用方
        print(json.dumps([{"file": None, "lines": [], "error": f"无法使用 PaddleOCR：{error}"}], ensure_ascii=False))
        return 2

    try:
        # enable_mkldnn=False：PaddleOCR 默认开启的加速指令在部分处理器上会报        # 「ConvertPirAttribute2RuntimeAttribute not support」（2026-12-05 实测），关掉后结果不变、只用处理器计算。
        # 最长边限制 2000 像素：再大只会更慢，读出的文字不会更多（2026-12-05 用一张 2560×3220 的架构图实测：
        # 52 秒降到 31 秒，行数与置信度持平）。
        engine = PaddleOCR(lang="ch", device="cpu", enable_mkldnn=False, text_det_limit_type="max", text_det_limit_side_len=2000)
    except TypeError:
        try:
            engine = PaddleOCR(lang="ch", use_angle_cls=True, use_gpu=False, show_log=False)
        except Exception as error:  # noqa: BLE001
            print(json.dumps([{"file": None, "lines": [], "error": f"PaddleOCR 初始化失败：{error}"}], ensure_ascii=False))
            return 2
    except Exception as error:  # noqa: BLE001
        print(json.dumps([{"file": None, "lines": [], "error": f"PaddleOCR 初始化失败：{error}"}], ensure_ascii=False))
        return 2

    results = []
    seen = {}
    for image in args.images:
        item = {"file": image, "lines": [], "error": None}
        try:
            digest = _fingerprint(image)
            first = seen.get(digest)
            if first is not None:
                item["duplicate_of"] = first
                results.append(item)
                continue
            seen[digest] = image
            if time.time() - started > args.time_budget:
                item["error"] = "超出本次识别的时间预算，这张图没有识别"
                results.append(item)
                continue
            pages = engine.predict(image) if hasattr(engine, "predict") else engine.ocr(image)
            collected = []
            for page in pages or []:
                collected.extend(_lines_from_result(page))
            item["lines"] = [
                {"text": line["text"], "score": round(line["score"], 4)}
                for line in _sort_lines(collected)
            ]
        except Exception as error:  # noqa: BLE001 - 一张图失败不影响其他图
            item["error"] = str(error)[:500]
        results.append(item)
    print(json.dumps(results, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
