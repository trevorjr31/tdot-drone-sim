# PX4 ⇄ browser bridge: MAVSDK (MAVLink/UDP) in, WebSocket out.
FROM python:3.15-slim

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir --root-user-action=ignore -r requirements.txt
COPY bridge.py drone.py compose.py compose_test.py route.py route_test.py plans.py plans_test.py schedule.py schedule_test.py store.py store_test.py traffic.py traffic_test.py users.py seed.py seed_test.py ./

ENV PYTHONUNBUFFERED=1
EXPOSE 8765
CMD ["python", "bridge.py"]
