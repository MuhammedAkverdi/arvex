export interface FaceRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MascotRig {
  mouth: FaceRegion;
  mouthInteriorPath: string;
  mouthLowerEdgePath: string;
  mouthInteriorMaxScale: number;
  mouthLowerEdgeTravel: number;
  mouthDynamics: {
    deadZone: number;
    inputGain: number;
    curve: number;
    maxOpenness: number;
    attack: number;
    release: number;
    neutralSnap: number;
  };
  leftEye: FaceRegion;
  rightEye: FaceRegion;
  idleStrength: number;
  blinkIntervalMin: number;
  blinkIntervalMax: number;
}

// Percentages are relative to the full source image. Calibrate only here.
export const mascotRig: MascotRig = {
  mouth: { x: 40.1, y: 54.85, width: 12.7, height: 3.45 },
  mouthInteriorPath: 'M 7 28 C 29 55 52 60 72 50 C 82 45 89 34 94 22 C 82 72 58 84 37 74 C 22 67 12 48 7 28 Z',
  mouthLowerEdgePath: 'M 10 31 C 30 59 53 64 73 53 C 84 47 90 34 94 23',
  mouthInteriorMaxScale: 0.58,
  mouthLowerEdgeTravel: 5.5,
  mouthDynamics: {
    deadZone: 0.045,
    inputGain: 0.82,
    curve: 1.3,
    maxOpenness: 0.58,
    attack: 17,
    release: 7.5,
    neutralSnap: 0.006,
  },
  leftEye: { x: 27.0, y: 37.7, width: 15.7, height: 13.4 },
  rightEye: { x: 52.1, y: 44.0, width: 15.2, height: 11.8 },
  idleStrength: 0.34,
  blinkIntervalMin: 2_700,
  blinkIntervalMax: 6_800,
};
