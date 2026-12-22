"""墨渠 MoChannel 的语音转文字脚本：用 faster-whisper（开源，MIT）把音频 / 视频里的说话内容转成带时间点的文字。

用法：python transcribe_audio.py 媒体文件 --model small --language zh --output_dir 输出目录 [--model_dir 模型目录]
结果：在输出目录里写一个 <媒体文件名>.json，内容为 {"segments": [{"start": 秒, "end": 秒, "text": "..."}, ...]}
与 faster-whisper 自带命令行的 JSON 输出结构一致，墨渠按同一套方式读取。

模型随墨渠安装包一起提供，由 --model_dir 指定，直接从本地读取，不联网下载。
没有给出 --model_dir 时（指定了别的模型），才由 faster-whisper 下载到本机缓存。
"""

import argparse
import json
import os
import pathlib
import sys


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="墨渠语音转文字")
    parser.add_argument("input")
    parser.add_argument("--model", default="small")
    parser.add_argument("--model_dir", default=None, help="随程序带的模型目录；给出后不从网络下载")
    parser.add_argument("--language", default="zh")
    parser.add_argument("--output_dir", required=True)
    args = parser.parse_args()

    try:
        from faster_whisper import WhisperModel
    except Exception as error:  # noqa: BLE001 - 原因原样交给调用方
        print(f"无法使用 faster-whisper：{error}", file=sys.stderr)
        return 2

    try:
        # int8：只用处理器时的精度与速度折中；有显卡的用户可以通过环境变量 MOCHANNEL_ASR_DEVICE=cuda 改用显卡。
        device = os.environ.get("MOCHANNEL_ASR_DEVICE", "cpu")
        compute_type = "float16" if device == "cuda" else "int8"
        if args.model_dir:
            if not os.path.isfile(os.path.join(args.model_dir, "model.bin")):
                print(f"语音转文字模型没有随程序带上：{args.model_dir}", file=sys.stderr)
                return 2
            # 本地模型目录：不让 faster-whisper 联网检查或下载任何东西。
            os.environ["HF_HUB_OFFLINE"] = "1"
            engine = WhisperModel(args.model_dir, device=device, compute_type=compute_type, local_files_only=True)
        else:
            # 自己指定的模型：国内网络访问 HuggingFace 不稳定时自动改用镜像站（已经下载过的不会重复下载）。
            os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
            engine = WhisperModel(args.model, device=device, compute_type=compute_type)
        segments, _info = engine.transcribe(args.input, language=args.language, vad_filter=True, beam_size=5)
        collected = [{"start": round(item.start, 3), "end": round(item.end, 3), "text": item.text.strip()} for item in segments]
    except Exception as error:  # noqa: BLE001
        print(f"转写失败：{error}", file=sys.stderr)
        return 3

    output = pathlib.Path(args.output_dir)
    output.mkdir(parents=True, exist_ok=True)
    name = pathlib.Path(args.input).name
    target = output / f"{pathlib.Path(name).stem}.json"
    target.write_text(json.dumps({"segments": collected}, ensure_ascii=False), encoding="utf-8")
    print(str(target))
    return 0


if __name__ == "__main__":
    sys.exit(main())
