"""
Tests for compose.py without calling Claude (a fake client stands in).

  docker run --rm --entrypoint python tdot/px4-bridge:dev -m unittest compose_test -v
"""

import asyncio
import json
import unittest
from types import SimpleNamespace

import compose

def step(**kw):
    return {**{k: None for k in compose.STEP_FIELDS}, **kw}


EATON_STEPS = [
    step(action="fly_to", place_kind="name", place="Eaton Centre"),
    step(action="circle", place_kind="name", place="Eaton Centre", laps=1),
    step(action="move", direction="north", distance=2, unit="blocks"),
    step(action="land"),
]
# Claude's answer (drone_id null: the drone being planned for) and what the bridge returns.
EATON = {
    "summary": "Fly to the Eaton Centre, circle it, go two blocks north, then land.",
    "questions": [],
    "routes": [{"drone_id": None, "steps": EATON_STEPS}],
}
DRONES = [
    {"id": 1, "name": "Drone 1", "inAir": False, "relAltM": 0},
    {"id": 2, "name": "Drone 2", "inAir": True, "relAltM": 30},
    {"id": 3, "name": "Drone 3", "inAir": False, "relAltM": 0},
]


class FakeClient:
    """Answers like client.beta.messages.create, recording the request."""

    def __init__(self, text=None, stop_reason="end_turn"):
        self.request = None
        self.text = text
        self.stop_reason = stop_reason
        self.beta = SimpleNamespace(messages=SimpleNamespace(create=self.create))

    async def create(self, **kwargs):
        self.request = kwargs
        content = [SimpleNamespace(type="text", text=self.text)] if self.text is not None else []
        return SimpleNamespace(
            stop_reason=self.stop_reason,
            content=content,
            usage=SimpleNamespace(input_tokens=900, output_tokens=200),
        )


def run(coro):
    return asyncio.run(coro)


class ComposeTest(unittest.TestCase):
    def test_returns_the_plan_and_sends_the_right_request(self):
        client = FakeClient(json.dumps(EATON))
        context = {"inAir": False, "relAltM": 0, "plannerAltM": 30, "ceilingM": 120, "secret": "not sent", "droneId": 2, "drones": DRONES}
        plan = run(compose.compose_route(client, "  go to the eaton centre, circle around it, go two blocks north and then land ", context))
        self.assertEqual(plan, {"summary": EATON["summary"], "questions": [], "routes": [{"droneId": 2, "steps": EATON_STEPS}]})
        r = client.request
        self.assertEqual(r["model"], "claude-opus-5-5")
        self.assertEqual(r["fallbacks"], "default")
        self.assertEqual(r["betas"], ["server-side-fallback-2026-07-01"])
        self.assertEqual(r["output_config"]["effort"], "low")
        self.assertEqual(r["output_config"]["format"], {"type": "json_schema", "schema": compose.PLAN_SCHEMA})
        self.assertNotIn("thinking", r)  # always on for this model
        msg = r["messages"][0]["content"]
        self.assertIn("Request: go to the eaton centre, circle around it, go two blocks north and then land", msg)
        self.assertIn('"ceilingM": 120', msg)
        self.assertIn('"planningFor": 2', msg)
        self.assertIn('"name": "Drone 3"', msg)
        self.assertNotIn("secret", msg)

    def test_a_route_per_drone_named(self):
        answer = {
            "summary": "Drone 1 to the CN Tower; drone 3 hovers for 30 s.",
            "questions": [],
            "routes": [
                {"drone_id": 1, "steps": [step(action="fly_to", place_kind="name", place="CN Tower")]},
                {"drone_id": 3, "steps": [step(action="hover", seconds=30)]},
            ],
        }
        plan = run(compose.compose_route(FakeClient(json.dumps(answer)), "drone 1 to the cn tower, drone 3 hover 30 s", {"droneId": 1, "drones": DRONES}))
        self.assertEqual([(r["droneId"], len(r["steps"])) for r in plan["routes"]], [(1, 1), (3, 1)])

    def test_unknown_or_repeated_drones_are_refused(self):
        ctx = {"droneId": 1, "drones": DRONES}
        unknown = {**EATON, "routes": [{"drone_id": 7, "steps": EATON_STEPS}]}
        with self.assertRaisesRegex(compose.ComposeError, "no drone 7"):
            run(compose.compose_route(FakeClient(json.dumps(unknown)), "drone 7 go", ctx))
        twice = {**EATON, "routes": [{"drone_id": None, "steps": EATON_STEPS}, {"drone_id": 1, "steps": EATON_STEPS}]}
        with self.assertRaisesRegex(compose.ComposeError, "two missions"):
            run(compose.compose_route(FakeClient(json.dumps(twice)), "go", ctx))

    def test_no_key(self):
        with self.assertRaisesRegex(compose.ComposeError, "API key"):
            run(compose.compose_route(None, "go north 100 m", {}))

    def test_empty_or_too_long(self):
        client = FakeClient(json.dumps(EATON))
        with self.assertRaisesRegex(compose.ComposeError, "Describe"):
            run(compose.compose_route(client, "   ", {}))
        with self.assertRaisesRegex(compose.ComposeError, "too long"):
            run(compose.compose_route(client, "go north " * 100, {}))
        self.assertIsNone(client.request)  # never sent

    def test_refusal(self):
        with self.assertRaisesRegex(compose.ComposeError, "declined"):
            run(compose.compose_route(FakeClient(None, "refusal"), "go north 100 m", {}))

    def test_bad_answers(self):
        bad_step = {**EATON, "routes": [{"drone_id": None, "steps": [{"action": "teleport"}]}]}
        for text in ("not json", json.dumps({"routes": "x", "questions": []}), json.dumps(bad_step)):
            with self.assertRaises(compose.ComposeError):
                run(compose.compose_route(FakeClient(text), "go north 100 m", {}))

    def test_questions_come_back(self):
        answer = {"summary": "", "questions": ["Which Union: the station or the building?"], "routes": []}
        plan = run(compose.compose_route(FakeClient(json.dumps(answer)), "go to union", {}))
        self.assertEqual(plan["questions"], ["Which Union: the station or the building?"])

    def test_schema_requires_every_field(self):
        route = compose.PLAN_SCHEMA["properties"]["routes"]["items"]
        self.assertEqual(sorted(route["required"]), ["drone_id", "steps"])
        one = route["properties"]["steps"]["items"]
        self.assertEqual(sorted(one["required"]), sorted(compose.STEP_FIELDS))
        self.assertFalse(one["additionalProperties"])



class RateLimitTest(unittest.TestCase):
    def test_a_sliding_hour_per_pilot(self):
        limit = compose.RateLimit(2, 3600)
        limit.take("ann", 0)
        limit.take("ann", 10)
        with self.assertRaisesRegex(ValueError, "2 missions in words this hour: try again in 60 min"):
            limit.take("ann", 20)
        limit.take("bob", 20)  # each pilot their own
        limit.take("ann", 3601)  # the first has dropped out of the hour

    def test_no_limit(self):
        limit = compose.RateLimit(0)
        for t in range(100):
            limit.take("ann", t)


if __name__ == "__main__":
    unittest.main()
