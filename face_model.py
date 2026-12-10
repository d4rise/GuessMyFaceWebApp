"""CPU inference for the local Jupyter application."""

from pathlib import Path
from threading import Lock

import cv2 as cv
import numpy as np


MODELS = Path(__file__).resolve().parent / "models"
THRESHOLD = 1.128
FEATURE_SIZE = 128
EXPRESSIONS = ("angry", "disgusted", "fearful", "happy", "neutral", "sad", "surprised")


def unit_vector(values):
    vector = np.asarray(values, dtype=np.float32)
    if vector.shape != (FEATURE_SIZE,) or not np.isfinite(vector).all():
        raise ValueError("Бет дескрипторының пішімі дұрыс емес.")
    norm = float(np.linalg.norm(vector))
    if not np.isfinite(norm) or norm == 0:
        raise ValueError("Бет дескрипторы жарамсыз.")
    return vector / norm


def nearest_profile(descriptor, profiles):
    query = unit_vector(descriptor)
    best_id, best_distance = None, None
    for profile in profiles:
        for sample in profile["vectors"]:
            distance = float(np.linalg.norm(query - unit_vector(sample)))
            if best_distance is None or distance < best_distance:
                best_id, best_distance = profile["id"], distance
    return {
        "id": best_id if best_distance is not None and best_distance <= THRESHOLD else None,
        "distance": best_distance,
        "threshold": THRESHOLD,
    }


class FaceModels:
    """YuNet detection, SFace embeddings and MobileFaceNet expression scores."""

    def __init__(self, directory=MODELS):
        directory = Path(directory)
        self.detector = cv.FaceDetectorYN.create(
            str(directory / "face_detection_yunet_2023mar.onnx"), "", (320, 320), 0.8, 0.3, 100
        )
        self.recognizer = cv.FaceRecognizerSF.create(
            str(directory / "face_recognition_sface_2021dec.onnx"), ""
        )
        self.expression = cv.dnn.readNet(
            str(directory / "facial_expression_recognition_mobilefacenet_2022july.onnx")
        )
        self.lock = Lock()

    def analyze(self, image, descriptors=False):
        height, width = image.shape[:2]
        if not 1 <= width <= 1920 or not 1 <= height <= 1920:
            raise ValueError("Кадрдың өлшемі қолдау аясынан тыс.")
        with self.lock:
            self.detector.setInputSize((width, height))
            _, faces = self.detector.detect(image)
            count = 0 if faces is None else len(faces)
            result = {"face_count": count, "face": None}
            if count != 1:
                return result

            face = faces[0]
            aligned = self.recognizer.alignCrop(image, face)
            # OpenCV Zoo MobileFaceNet expects aligned RGB pixels in [-1, 1].
            blob = cv.dnn.blobFromImage(aligned, 1 / 127.5, (112, 112), (127.5,) * 3, swapRB=True)
            self.expression.setInput(blob, "data")
            logits = self.expression.forward("label").reshape(-1)
            weights = np.exp(logits - logits.max())
            probabilities = weights / weights.sum()
            data = {
                "box": dict(zip(("x", "y", "width", "height"), map(float, face[:4]))),
                "expressions": dict(zip(EXPRESSIONS, map(float, probabilities))),
            }
            if descriptors:
                features = self.recognizer.feature(aligned).reshape(-1)
                data["descriptor"] = unit_vector(features).tolist()
            result["face"] = data
            return result

    def analyze_bytes(self, jpeg, descriptors=False):
        image = cv.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv.IMREAD_COLOR)
        if image is None:
            raise ValueError("Кадрды оқу мүмкін болмады.")
        return self.analyze(image, descriptors)
