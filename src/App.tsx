/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { motion } from 'motion/react';
import { 
  Compass, RotateCcw, AlertCircle, 
  ShieldCheck, ExternalLink, Radio, 
  Magnet, Activity
} from 'lucide-react';
import packageJson from '../package.json';

const APP_VERSION = packageJson.version;

// Sensor smoothing & UI refresh tuning (Samsung Galaxy A56 IMU / Android 15)
const SMOOTHING_TAU_MS = 220;     // Low-pass filter time constant (higher = calmer)
const UI_UPDATE_INTERVAL_MS = 200; // Refresh UI ~5 times per second
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

// --- Math & 3D Orientation Helpers ---

const normalizeAngle = (deg: number) => ((deg % 360) + 360) % 360;

const shortestAngleDelta = (from: number, to: number) =>
  ((((to - from) % 360) + 540) % 360) - 180;

const getEmaAlpha = (dtMs: number) => {
  const clampedDt = Math.max(1, Math.min(500, dtMs));
  return 1 - Math.exp(-clampedDt / SMOOTHING_TAU_MS);
};

const smoothLinear = (prev: number | null, next: number, alpha: number) =>
  prev === null ? next : prev + (next - prev) * alpha;

const smoothAngle = (prev: number | null, next: number, alpha: number) => {
  if (prev === null) return normalizeAngle(next);
  return normalizeAngle(prev + shortestAngleDelta(prev, next) * alpha);
};

const getScreenOrientationAngle = () => {
  if (typeof window === 'undefined') return 0;
  return window.screen?.orientation?.angle ?? 0;
};

/**
 * Exact 3D tilt-compensated compass heading from W3C Z-X'-Y'' Euler angles
 * (deviceorientationabsolute backed by Android TYPE_ROTATION_VECTOR on Samsung Galaxy A56).
 * Avoids the tilt/gimbal-lock errors of naive `360 - alpha` when holding the phone upright or rolled.
 */
function computeFromOrientationEuler(
  alphaDeg: number,
  betaDeg: number,
  gammaDeg: number,
  screenAngleDeg: number
): { heading: number; tiltDeg: number; estMag: { x: number; y: number; z: number } } {
  const a = alphaDeg * DEG2RAD;
  const b = betaDeg * DEG2RAD;
  const g = gammaDeg * DEG2RAD;

  const cA = Math.cos(a);
  const sA = Math.sin(a);
  const cB = Math.cos(b);
  const sB = Math.sin(b);
  const cG = Math.cos(g);
  const sG = Math.sin(g);

  // Rotation matrix R = Rz(alpha) * Rx(beta) * Ry(gamma) (Device -> Earth ENU)
  const r11 = cA * cG - sA * sB * sG;
  const r21 = sA * cG + cA * sB * sG;
  const r31 = -cB * sG;

  const r22 = cA * cB;
  const r32 = sB;

  const r13 = cA * sG + sA * sB * cG;
  const r23 = sA * sG - cA * sB * cG;
  const r33 = cB * cG;

  // True geometric tilt angle between screen normal (+z_dev) and vertical (+Z_earth)
  const tiltDeg = Math.acos(Math.max(-1, Math.min(1, r33))) * RAD2DEG;

  // Horizontal forward azimuth:
  // Primary: perpendicular to device right edge (+x_dev) -> accurate from flat (0°) through vertical (90°+) and moderate roll.
  // Fallback (when rolled ~90° onto side edge): horizontal projection of back of phone (-z_dev).
  const horizXLen = Math.hypot(r11, r21);
  const rawHeadingRad =
    horizXLen >= 0.25 ? Math.atan2(-r21, r11) : Math.atan2(-r13, -r23);

  const heading = normalizeAngle(rawHeadingRad * RAD2DEG + screenAngleDeg);

  // Estimated 3D magnetic vector in device coordinates: B_dev = R^T * B_earth (Central Europe ~49 µT, 66° dip)
  const bN = 20;
  const bU = -45;
  const estMag = {
    x: r21 * bN + r31 * bU,
    y: r22 * bN + r32 * bU,
    z: r23 * bN + r33 * bU,
  };

  return { heading, tiltDeg, estMag };
}

/**
 * Exact Android SensorManager.getRotationMatrix-equivalent tilt-compensated heading
 * directly from 3D Magnetometer (µT) and W3C/Android Gravity vector (m/s², +Z up when flat).
 */
function computeHeadingFromMagAndGravity(
  mx: number,
  my: number,
  mz: number,
  ax: number,
  ay: number,
  az: number,
  screenAngleDeg: number
): { heading: number; tiltDeg: number } | null {
  const normA = Math.hypot(ax, ay, az);
  if (normA < 1) return null;

  const ux = ax / normA;
  const uy = ay / normA;
  const uz = az / normA;

  // East vector: H = M x U
  const hx = my * uz - mz * uy;
  const hy = mz * ux - mx * uz;
  const hz = mx * uy - my * ux;
  const normH = Math.hypot(hx, hy, hz);
  if (normH < 0.1) return null;

  const ex = hx / normH;
  const ey = hy / normH;
  const ez = hz / normH;

  // Strictly horizontal North vector: N = U x E
  const nx = uy * ez - uz * ey;
  const ny = uz * ex - ux * ez;
  const nz = ux * ey - uy * ex;

  const tiltDeg = Math.acos(Math.max(-1, Math.min(1, uz))) * RAD2DEG;

  const horizXLen = Math.hypot(ex, nx);
  const rawHeadingRad =
    horizXLen >= 0.25 ? Math.atan2(-nx, ex) : Math.atan2(-ez, -nz);

  return {
    heading: normalizeAngle(rawHeadingRad * RAD2DEG + screenAngleDeg),
    tiltDeg,
  };
}

// --- Types ---

interface GyroData {
  alpha: number | null;
  beta: number | null;
  gamma: number | null;
}

interface MagData {
  x: number | null;
  y: number | null;
  z: number | null;
  isSimulated?: boolean;
}

interface AccelData {
  x: number | null;
  y: number | null;
  z: number | null;
}

// Global sensor types for experimental APIs
declare global {
  interface Window {
    Magnetometer: any;
    Accelerometer: any;
  }
}

export default function App() {
  // Navigation State
  const [activeTab, setActiveTab] = useState<'gyro' | 'magnetic'>('gyro');
  
  // Gyroscope State
  const [gyroData, setGyroData] = useState<GyroData>({ alpha: 0, beta: 0, gamma: 0 });
  const [gyroRotation, setGyroRotation] = useState<number>(0);
  const [permissionStatus, setPermissionStatus] = useState<'default' | 'granted' | 'denied'>('default');
  const [error, setError] = useState<string | null>(null);

  // Magnetometer State
  const [magData, setMagData] = useState<MagData>({ x: 0, y: 0, z: 0, isSimulated: false });
  const [calculatedHeading, setCalculatedHeading] = useState<number | null>(null);
  const [compassRotation, setCompassRotation] = useState<number>(0);
  const [tiltAmount, setTiltAmount] = useState<number | null>(null);

  // Remote Sync State
  const [targetOrigin, setTargetOrigin] = useState<string>('https://example.com');
  const [isBroadcasting, setIsBroadcasting] = useState<boolean>(false);
  const [broadcastError, setBroadcastError] = useState<string | null>(null);
  const targetWindowRef = useRef<Window | null>(null);
  const isBroadcastingRef = useRef<boolean>(false);
  const targetOriginRef = useRef<string>(targetOrigin);

  // Sensor Refs (updated at native rate, flushed to React state at UI_UPDATE_INTERVAL_MS)
  const smoothedGyroRef = useRef<GyroData & { lastTs: number; hasData: boolean }>({
    alpha: null,
    beta: null,
    gamma: null,
    lastTs: 0,
    hasData: false,
  });
  const smoothedAccelRef = useRef<AccelData & { lastTs: number; hasData: boolean }>({
    x: null,
    y: null,
    z: null,
    lastTs: 0,
    hasData: false,
  });
  const smoothedMagRef = useRef<MagData & { lastTs: number }>({
    x: null,
    y: null,
    z: null,
    isSimulated: false,
    lastTs: 0,
  });
  const smoothedEstMagRef = useRef<{ x: number | null; y: number | null; z: number | null; lastTs: number }>({
    x: null,
    y: null,
    z: null,
    lastTs: 0,
  });
  const smoothedHeadingRef = useRef<{ value: number | null; lastTs: number }>({
    value: null,
    lastTs: 0,
  });
  const smoothedEulerTiltRef = useRef<{ value: number | null; lastTs: number }>({
    value: null,
    lastTs: 0,
  });
  const hasAbsoluteOrientationRef = useRef<boolean>(false);
  const hasRealMagReadingRef = useRef<boolean>(false);
  const compassRotationRef = useRef<number>(0);
  const lastHeadingForRotationRef = useRef<number | null>(null);
  const gyroRotationRef = useRef<number>(0);
  const lastAlphaForRotationRef = useRef<number | null>(null);
  const magSensorRef = useRef<any>(null);
  const accSensorRef = useRef<any>(null);

  useEffect(() => {
    isBroadcastingRef.current = isBroadcasting;
  }, [isBroadcasting]);

  useEffect(() => {
    targetOriginRef.current = targetOrigin;
  }, [targetOrigin]);

  // --- Sensor Event Handlers (Smoothed into Refs) ---

  const handleOrientation = useCallback((event: DeviceOrientationEvent) => {
    // On Samsung Galaxy A56 (Android Chrome / Samsung Internet), both deviceorientationabsolute
    // and deviceorientation fire. Prioritize absolute orientation so relative/absolute streams never collide.
    if (event.absolute && event.alpha !== null) {
      hasAbsoluteOrientationRef.current = true;
    } else if (hasAbsoluteOrientationRef.current && !event.absolute) {
      return;
    }

    const now = performance.now();
    const g = smoothedGyroRef.current;
    const k = g.lastTs ? getEmaAlpha(now - g.lastTs) : 1;
    g.lastTs = now;

    if (event.alpha !== null) g.alpha = smoothAngle(g.alpha, event.alpha, k);
    if (event.beta !== null) g.beta = smoothLinear(g.beta, event.beta, k);
    if (event.gamma !== null) g.gamma = smoothLinear(g.gamma, event.gamma, k);
    g.hasData = true;

    // Compute exact 3D tilt-compensated heading from atomic raw (alpha, beta, gamma) BEFORE smoothing
    // so Euler-angle jumps near 90° pitch never distort the compass heading.
    if (!hasRealMagReadingRef.current) {
      const screenAngle = getScreenOrientationAngle();
      let rawHeading: number | null = null;
      let rawTilt: number | null = null;

      if (event.alpha !== null && event.beta !== null && event.gamma !== null) {
        const computed = computeFromOrientationEuler(
          event.alpha,
          event.beta,
          event.gamma,
          screenAngle
        );
        rawHeading = computed.heading;
        rawTilt = computed.tiltDeg;

        const em = smoothedEstMagRef.current;
        const ek = em.lastTs ? getEmaAlpha(now - em.lastTs) : 1;
        em.lastTs = now;
        em.x = smoothLinear(em.x, computed.estMag.x, ek);
        em.y = smoothLinear(em.y, computed.estMag.y, ek);
        em.z = smoothLinear(em.z, computed.estMag.z, ek);
      } else if ((event as any).webkitCompassHeading !== undefined) {
        rawHeading = normalizeAngle((event as any).webkitCompassHeading + screenAngle);
      } else if (event.alpha !== null) {
        rawHeading = normalizeAngle(360 - event.alpha + screenAngle);
      }

      if (rawHeading !== null) {
        const h = smoothedHeadingRef.current;
        const hk = h.lastTs ? getEmaAlpha(now - h.lastTs) : 1;
        h.lastTs = now;
        h.value = smoothAngle(h.value, rawHeading, hk);
      }

      if (rawTilt !== null) {
        const t = smoothedEulerTiltRef.current;
        const tk = t.lastTs ? getEmaAlpha(now - t.lastTs) : 1;
        t.lastTs = now;
        t.value = smoothLinear(t.value, rawTilt, tk);
      }
    }
  }, []);

  const handleMotion = useCallback((event: DeviceMotionEvent) => {
    const acc = event.accelerationIncludingGravity;
    if (!acc) return;

    const now = performance.now();
    const a = smoothedAccelRef.current;
    const k = a.lastTs ? getEmaAlpha(now - a.lastTs) : 1;
    a.lastTs = now;

    if (acc.x !== null) a.x = smoothLinear(a.x, acc.x, k);
    if (acc.y !== null) a.y = smoothLinear(a.y, acc.y, k);
    if (acc.z !== null) a.z = smoothLinear(a.z, acc.z, k);
    a.hasData = true;
  }, []);

  // --- Effect: Manage Listeners & Throttled UI Flush ---
  useEffect(() => {
    if (permissionStatus !== 'granted') return;

    window.addEventListener('deviceorientation', handleOrientation);
    window.addEventListener('deviceorientationabsolute', handleOrientation);
    window.addEventListener('devicemotion', handleMotion);

    const flushToUI = () => {
      const g = smoothedGyroRef.current;
      const a = smoothedAccelRef.current;
      const m = smoothedMagRef.current;
      const em = smoothedEstMagRef.current;
      const screenAngle = getScreenOrientationAngle();

      if (g.hasData) {
        const nextGyro: GyroData = {
          alpha: g.alpha,
          beta: g.beta,
          gamma: g.gamma,
        };
        setGyroData(nextGyro);

        if (g.alpha !== null) {
          if (lastAlphaForRotationRef.current === null) {
            gyroRotationRef.current = g.alpha;
          } else {
            gyroRotationRef.current += shortestAngleDelta(lastAlphaForRotationRef.current, g.alpha);
          }
          lastAlphaForRotationRef.current = g.alpha;
          setGyroRotation(gyroRotationRef.current);
        }

        // Broadcast smoothed gyro data if Remote Sync is active
        if (isBroadcastingRef.current && targetWindowRef.current) {
          try {
            if (!targetWindowRef.current.closed) {
              targetWindowRef.current.postMessage(
                { type: 'GYRO_DATA', payload: nextGyro, timestamp: Date.now() },
                targetOriginRef.current
              );
            } else {
              setIsBroadcasting(false);
              targetWindowRef.current = null;
            }
          } catch {
            /* ignore cross-origin postMessage errors */
          }
        }
      }

      // 1. Compute Tilt & Heading
      let heading: number | null = smoothedHeadingRef.current.value;
      let tiltDeg: number | null = smoothedEulerTiltRef.current.value;

      if (a.hasData && a.x !== null && a.y !== null && a.z !== null) {
        const normA = Math.hypot(a.x, a.y, a.z);
        if (normA >= 1) {
          tiltDeg = Math.acos(Math.max(-1, Math.min(1, a.z / normA))) * RAD2DEG;
        }
      }

      if (
        hasRealMagReadingRef.current &&
        m.x !== null &&
        m.y !== null &&
        m.z !== null
      ) {
        const ax = a.x ?? 0;
        const ay = a.y ?? 0;
        const az = a.z ?? 9.81;
        const magResult = computeHeadingFromMagAndGravity(
          m.x,
          m.y,
          m.z,
          ax,
          ay,
          az,
          screenAngle
        );

        if (magResult) {
          const now = performance.now();
          const h = smoothedHeadingRef.current;
          const hk = h.lastTs ? getEmaAlpha(now - h.lastTs) : 1;
          h.lastTs = now;
          h.value = smoothAngle(h.value, magResult.heading, hk);
          heading = h.value;
          tiltDeg = magResult.tiltDeg;
        }

        setMagData({ x: m.x, y: m.y, z: m.z, isSimulated: false });
      } else if (em.x !== null && em.y !== null && em.z !== null) {
        setMagData({ x: em.x, y: em.y, z: em.z, isSimulated: true });
      }

      if (tiltDeg !== null) {
        setTiltAmount(Math.min(180, Math.max(0, tiltDeg)));
      }

      if (heading !== null) {
        setCalculatedHeading(heading);

        // Unwrap rotation angle so crossing North (359° -> 0°) never spins backwards 360°
        if (lastHeadingForRotationRef.current === null) {
          compassRotationRef.current = -heading;
        } else {
          const delta = shortestAngleDelta(lastHeadingForRotationRef.current, heading);
          compassRotationRef.current -= delta;
        }
        lastHeadingForRotationRef.current = heading;
        setCompassRotation(compassRotationRef.current);
      }
    };

    const intervalId = window.setInterval(flushToUI, UI_UPDATE_INTERVAL_MS);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('deviceorientation', handleOrientation);
      window.removeEventListener('deviceorientationabsolute', handleOrientation);
      window.removeEventListener('devicemotion', handleMotion);
      try {
        magSensorRef.current?.stop();
        accSensorRef.current?.stop();
      } catch {
        /* ignore */
      }
    };
  }, [permissionStatus, handleOrientation, handleMotion]);

  const requestPermission = async () => {
    setError(null);

    // 1. DeviceOrientation & Motion (iOS requirement)
    if (typeof (DeviceOrientationEvent as any).requestPermission === 'function') {
      try {
        const response = await (DeviceOrientationEvent as any).requestPermission();
        if (response === 'granted') {
          if (typeof (DeviceMotionEvent as any).requestPermission === 'function') {
            await (DeviceMotionEvent as any).requestPermission();
          }
          setPermissionStatus('granted');
        } else {
          setPermissionStatus('denied');
        }
      } catch {
        setError("Sensor access failed.");
      }
    } else {
      // Android (Samsung Galaxy A56) / Desktop browsers
      setPermissionStatus('granted');
    }

    // 2. Try Generic Sensor Magnetometer & Accelerometer API (Android/Chrome when enabled)
    if ('Magnetometer' in window) {
      try {
        magSensorRef.current?.stop();
        accSensorRef.current?.stop();

        const mag = new window.Magnetometer({ frequency: 10 });
        magSensorRef.current = mag;

        mag.addEventListener('reading', () => {
          const now = performance.now();
          const m = smoothedMagRef.current;
          const k = m.lastTs ? getEmaAlpha(now - m.lastTs) : 1;
          m.lastTs = now;
          m.x = smoothLinear(m.x, mag.x, k);
          m.y = smoothLinear(m.y, mag.y, k);
          m.z = smoothLinear(m.z, mag.z, k);
          m.isSimulated = false;
          hasRealMagReadingRef.current = true;
        });

        mag.addEventListener('error', () => {
          hasRealMagReadingRef.current = false;
        });

        mag.start();

        if ('Accelerometer' in window) {
          const acc = new window.Accelerometer({ frequency: 10 });
          accSensorRef.current = acc;

          acc.addEventListener('reading', () => {
            const now = performance.now();
            const a = smoothedAccelRef.current;
            const k = a.lastTs ? getEmaAlpha(now - a.lastTs) : 1;
            a.lastTs = now;
            a.x = smoothLinear(a.x, acc.x, k);
            a.y = smoothLinear(a.y, acc.y, k);
            a.z = smoothLinear(a.z, acc.z, k);
            a.hasData = true;
          });

          acc.start();
        }
      } catch {
        hasRealMagReadingRef.current = false;
        console.warn("Magnetometer API access denied.");
      }
    }
  };

  // --- Navigation Helpers ---

  const goToGyro = () => setActiveTab('gyro');
  const goToMag = () => setActiveTab('magnetic');

  const handleDragEnd = (_: any, info: any) => {
    // Highly sensitive for mobile devices
    const threshold = 30;
    const velocityThreshold = 100;
    
    if (info.offset.x < -threshold || info.velocity.x < -velocityThreshold) {
      if (activeTab === 'gyro') setActiveTab('magnetic');
    } else if (info.offset.x > threshold || info.velocity.x > velocityThreshold) {
      if (activeTab === 'magnetic') setActiveTab('gyro');
    }
  };

  // --- Broadcast Utils ---

  const startBroadcast = () => {
    setBroadcastError(null);
    try {
      new URL(targetOrigin);
    } catch {
      setBroadcastError("Invalid URL.");
      return;
    }
    const newWin = window.open(targetOrigin, '_blank');
    if (!newWin) {
      setBroadcastError("Popup blocked!");
      return;
    }
    targetWindowRef.current = newWin;
    setIsBroadcasting(true);
  };

  const formatValue = (val: number | null) => (val !== null ? val.toFixed(1) : 'N/A');

  // --- Render Helpers ---

  const renderGyroPage = () => (
    <div className="w-full flex-shrink-0 flex flex-col gap-6">
      {/* Page Heading */}
      <div className="text-center">
        <div className="inline-flex p-2 bg-indigo-50 text-indigo-600 rounded-full mb-2">
          <Activity size={16} />
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Gyroscope Explorer</h1>
        <p className="text-slate-500 text-sm">Alpha, Beta, Gamma values</p>
      </div>

      {/* Sensor Data Card */}
      <section className="bg-white p-6 rounded-3xl shadow-sm border border-slate-100">
        {permissionStatus !== 'granted' ? (
          <div className="flex flex-col items-center py-4">
             <ShieldCheck size={48} strokeWidth={1.5} className="text-indigo-600 mb-4" />
             <p className="text-center text-slate-600 text-sm mb-6">Permission required to read motion sensors.</p>
             {error && <p className="text-xs text-red-500 mb-4">{error}</p>}
             <button onClick={requestPermission} className="w-full py-4 bg-indigo-600 text-white font-semibold rounded-2xl">Enable Sensors</button>
          </div>
        ) : (
          <div className="space-y-4">
            {[
              { label: 'Alpha (Z-axis)', val: gyroData.alpha, icon: Compass, color: 'text-indigo-600' },
              { label: 'Beta (X-axis)', val: gyroData.beta, icon: RotateCcw, color: 'text-emerald-600', extra: 'rotate-90' },
              { label: 'Gamma (Y-axis)', val: gyroData.gamma, icon: RotateCcw, color: 'text-amber-600' }
            ].map((s) => (
              <div key={s.label} className="flex items-center gap-3 text-slate-700">
                <div className={`w-10 h-10 rounded-xl bg-slate-50 flex items-center justify-center ${s.color}`}>
                  <s.icon size={20} className={s.extra} />
                </div>
                <div>
                  <p className="text-xs text-slate-400 font-medium">{s.label}</p>
                  <p className="text-xl font-mono font-bold">{formatValue(s.val)}°</p>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Visualizer */}
      {permissionStatus === 'granted' && (
        <section className="bg-white p-8 rounded-3xl shadow-sm border border-slate-100 flex items-center justify-center overflow-hidden relative min-h-[200px]">
          <div className="relative w-32 h-32 flex items-center justify-center">
            <div className="absolute inset-0 border-2 border-slate-100 rounded-full"></div>
            <motion.div
              animate={{
                x: Math.max(-44, Math.min(44, (gyroData.gamma || 0) * 1.1)),
                y: Math.max(-44, Math.min(44, (gyroData.beta || 0) * 1.1)),
                rotateZ: gyroRotation
              }}
              transition={{ type: 'spring', stiffness: 120, damping: 20 }}
              className="w-12 h-12 bg-gradient-to-br from-indigo-500 to-indigo-700 rounded-xl shadow-xl flex items-center justify-center"
            />
          </div>
        </section>
      )}

      {/* Sync Card */}
      <section className="bg-white p-6 rounded-3xl shadow-sm border border-slate-100">
        <div className="flex items-center justify-between mb-4">
          <label className="text-xs font-bold text-slate-400 uppercase">Remote Sync</label>
          {isBroadcasting && <span className="flex items-center gap-1 text-[10px] font-bold text-indigo-600 animate-pulse"><Radio size={12} /> LIVE</span>}
        </div>
        <div className="space-y-3">
          <input type="text" value={targetOrigin} onChange={(e) => setTargetOrigin(e.target.value)} disabled={isBroadcasting} className="w-full bg-slate-50 border border-slate-100 rounded-xl px-4 py-3 text-xs font-mono" />
          {broadcastError && <p className="text-xs text-red-500">{broadcastError}</p>}
          {!isBroadcasting ? (
            <button onClick={startBroadcast} disabled={permissionStatus !== 'granted'} className="w-full py-3 bg-slate-900 text-white text-xs font-semibold rounded-xl flex items-center justify-center gap-2 disabled:opacity-40">
              <ExternalLink size={14} /> Open & Start Sync
            </button>
          ) : (
            <button onClick={() => setIsBroadcasting(false)} className="w-full py-3 bg-red-500 text-white text-xs font-semibold rounded-xl">Stop Sync</button>
          )}
        </div>
      </section>
    </div>
  );

  const renderMagPage = () => (
    <div className="w-full flex-shrink-0 flex flex-col gap-6">
      {/* Page Heading */}
      <div className="text-center">
        <div className="inline-flex p-2 bg-rose-50 text-rose-600 rounded-full mb-2">
          <Magnet size={16} />
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Magnetometer Explorer</h1>
        <p className="text-slate-500 text-sm">Magnetic field & Compass</p>
      </div>

      {/* Raw Data Card */}
      <section className="bg-white p-6 rounded-3xl shadow-sm border border-slate-100">
        <h2 className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-4">
          {magData.isSimulated ? 'Estimated Magnetic Vector (μT)' : 'Raw Magnetic Field (μT)'}
        </h2>
        <div className="grid grid-cols-3 gap-4">
          {[
            { label: 'X', val: magData.x, color: 'text-rose-500' },
            { label: 'Y', val: magData.y, color: 'text-indigo-500' },
            { label: 'Z', val: magData.z, color: 'text-emerald-500' }
          ].map((s) => (
            <div key={s.label} className="bg-slate-50 p-3 rounded-2xl text-center">
              <p className={`text-[10px] font-bold ${s.color} mb-1 uppercase tracking-tighter`}>{s.label}-Axis</p>
              <p className="text-lg font-mono font-bold text-slate-700">{formatValue(s.val)}</p>
            </div>
          ))}
        </div>
        {magData.isSimulated && (
           <p className="mt-4 text-[8px] text-amber-600 bg-amber-50 p-2 rounded-lg flex items-center gap-1 leading-tight">
             <AlertCircle size={10} /> Rohe Magnetometer-Daten werden von diesem Browser blockiert. Der 3D-Vektor wird aus der absoluten Geräteorientierung berechnet.
           </p>
        )}
      </section>

      {/* Compass Calculation Card */}
      <section className="bg-white p-6 rounded-3xl shadow-sm border border-slate-100 flex flex-col items-center">
        <h2 className="text-[10px] font-bold text-slate-400 uppercase tracking-widest w-full mb-6">Tilt-Compensated Heading</h2>
        
        <div className="relative w-48 h-48 flex items-center justify-center bg-slate-50 rounded-full border border-slate-100 mb-8 overflow-hidden shadow-inner">
          {/* Fixed top heading marker (phone direction) */}
          <div className="absolute top-1.5 w-1 h-3.5 bg-slate-800 rounded-full z-10"></div>

          {/* Rotating Compass Rose & North-South Needle */}
          <motion.div 
            animate={{ rotate: compassRotation }}
            transition={{ type: 'spring', stiffness: 80, damping: 20 }}
            className="w-40 h-40 relative"
          >
            {[
              { deg: 0, label: 'N', isNorth: true },
              { deg: 90, label: 'E', isNorth: false },
              { deg: 180, label: 'S', isNorth: false },
              { deg: 270, label: 'W', isNorth: false }
            ].map(({ deg, label, isNorth }) => (
              <div 
                key={deg} 
                className={`absolute w-full h-full text-xs font-bold flex justify-center py-1.5 ${
                  isNorth ? 'text-rose-500 font-extrabold' : 'text-slate-400'
                }`}
                style={{ transform: `rotate(${deg}deg)` }}
              >
                {label}
              </div>
            ))}

            {/* Proper North-South Compass Needle aligned strictly to N (0°) / S (180°) */}
            <div className="absolute inset-0 flex items-center justify-center">
              <svg
                width="64"
                height="64"
                viewBox="0 0 64 64"
                fill="none"
                aria-label="Compass Needle pointing North"
              >
                {/* North half (Red, pointing straight up to N) */}
                <polygon points="32,6 25,32 39,32" className="fill-rose-500" />
                {/* South half (Muted slate, pointing straight down to S) */}
                <polygon points="32,58 25,32 39,32" className="fill-slate-300" />
                {/* Center pivot */}
                <circle cx="32" cy="32" r="4" className="fill-slate-800" />
                <circle cx="32" cy="32" r="1.5" className="fill-white" />
              </svg>
            </div>
          </motion.div>
        </div>

        <div className="grid grid-cols-2 gap-8 w-full">
          <div className="text-center">
            <p className="text-[10px] font-extrabold text-slate-400 uppercase tracking-widest mb-1">Heading</p>
            <p className="text-3xl font-mono font-black text-rose-600">{(calculatedHeading || 0).toFixed(0)}°</p>
          </div>
          <div className="text-center">
            <p className="text-[10px] font-extrabold text-slate-400 uppercase tracking-widest mb-1">Tilt</p>
            <p className="text-3xl font-mono font-black text-indigo-600">{(tiltAmount || 0).toFixed(0)}°</p>
          </div>
        </div>
      </section>
      
      <p className="text-[10px] text-slate-400 text-center px-4 leading-relaxed italic">
        3D tilt-compensated compass using full rotation-matrix projection (flat to vertical).
      </p>
    </div>
  );

  return (
    <div className="fixed inset-0 bg-slate-50 text-slate-900 font-sans overflow-hidden select-none">
      {/* Device Optimization Note */}
      <div className="absolute top-4 left-5 z-50 pointer-events-none select-none">
        <span className="text-[10px] font-medium text-slate-400 tracking-wide">
          optimized for Samsung A56
        </span>
      </div>

      {/* Navigation Dots - Now clickable as a fallback */}
      <div className="absolute top-0 left-0 w-full z-50 px-6 py-10 flex justify-center gap-5">
        <button 
          onClick={goToGyro}
          className="p-2 transition-transform active:scale-90"
          aria-label="Go to Gyroscope"
        >
          <div className={`w-2.5 h-2.5 rounded-full transition-all duration-300 ${activeTab === 'gyro' ? 'bg-indigo-600 ring-4 ring-indigo-100 scale-125' : 'bg-slate-300'}`} />
        </button>
        <button 
          onClick={goToMag}
          className="p-2 transition-transform active:scale-90"
          aria-label="Go to Magnetometer"
        >
          <div className={`w-2.5 h-2.5 rounded-full transition-all duration-300 ${activeTab === 'magnetic' ? 'bg-rose-600 ring-4 ring-rose-100 scale-125' : 'bg-slate-300'}`} />
        </button>
      </div>

      {/* App Version */}
      <div
        className="absolute top-4 right-5 z-50 pointer-events-none select-none"
        aria-label={`Version ${APP_VERSION}`}
      >
        <span className="text-[11px] font-mono font-semibold text-slate-400 tracking-wide">
          v{APP_VERSION}
        </span>
      </div>

      <motion.div
        drag="x"
        dragDirectionLock
        dragConstraints={{ left: 0, right: 0 }}
        dragElastic={0.8}
        onDragEnd={handleDragEnd}
        animate={{ x: activeTab === 'gyro' ? '0%' : '-100%' }}
        transition={{ type: 'spring', stiffness: 300, damping: 35 }}
        style={{ touchAction: 'pan-y' }}
        className="h-full flex w-full cursor-grab active:cursor-grabbing"
      >
        {/* All content wrapped in scrollable containers for small screens */}
        <div className="w-full flex-shrink-0 h-full overflow-y-auto px-6 py-16 scrollbar-hide">
          <div className="max-w-md mx-auto min-h-full flex flex-col">
            {renderGyroPage()}
          </div>
        </div>

        <div className="w-full flex-shrink-0 h-full overflow-y-auto px-6 py-16 scrollbar-hide">
          <div className="max-w-md mx-auto min-h-full flex flex-col">
            {renderMagPage()}
          </div>
        </div>
      </motion.div>

      {/* Swipe Hint */}
      <div className="absolute bottom-12 left-0 w-full text-center pointer-events-none opacity-30">
        <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400 animate-pulse">
          {activeTab === 'gyro' ? '← Swipe for Magnetic' : 'Swipe for Gyroscope →'}
        </p>
      </div>
    </div>
  );
}
