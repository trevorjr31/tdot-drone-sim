#!/usr/bin/env bash
# Starts PX4 SITL with the SIH quadcopter, headless.
#
# Home position comes from PX4_HOME_LAT / PX4_HOME_LON / PX4_HOME_ALT
# (altitude in metres above mean sea level), set in docker-compose.yml, unless a home was
# picked in the app ("Add a drone"): the bridge writes it to /config/px4-home-<instance>.txt
# ("lat lon alt"), which wins from then on.
# PX4_INSTANCE (0, 1, 2, …) is PX4's instance number: its MAVLink system ID is one more,
# and its UDP ports are offset by it (API link 14540 + instance), so several PX4s can share
# one network (the bridge's).
# PX4_LOGGING=1 turns PX4's onboard flight logging back on (off by default: it
# writes gigabytes over a session into /px4/log).
set -euo pipefail

model="${PX4_SIM_MODEL:-sihsim_quadx}"
instance="${PX4_INSTANCE:-0}"
echo "Starting PX4 SITL (${PX4_VERSION:-unknown}) model=${model} instance=${instance}"

home_file="/config/px4-home-${instance}.txt"
if [ -f "${home_file}" ]; then
  read -r lat lon alt < "${home_file}" || true
  num='^-?[0-9]+(\.[0-9]+)?$'
  if [[ "${lat:-}" =~ $num && "${lon:-}" =~ $num && "${alt:-}" =~ $num ]]; then
    export PX4_HOME_LAT="${lat}" PX4_HOME_LON="${lon}" PX4_HOME_ALT="${alt}"
    echo "Home picked in the app (${home_file})"
  else
    echo "Ignoring ${home_file}: not \"lat lon alt\""
  fi
fi
echo "Home: lat=${PX4_HOME_LAT:-?} lon=${PX4_HOME_LON:-?} alt=${PX4_HOME_ALT:-?} m AMSL"

if [ "${PX4_LOGGING:-0}" = "1" ]; then export SDLOG_MODE=1; else export SDLOG_MODE=-1; fi

# Same as `make px4_sitl sihsim_quadx`, without needing the source tree: PX4 finds its
# startup scripts in /px4/etc and keeps its state (params, dataman, logs) in /px4.
cd /px4
exec env PX4_SIM_MODEL="${model}" PX4_SIMULATOR=sihsim /px4/bin/px4 -i "${instance}"
