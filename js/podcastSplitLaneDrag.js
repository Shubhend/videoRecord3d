/**
 * Drag the 3D model in a split panel to update placement sliders (AR-style positioning).
 */
import * as THREE from 'three';
import { HUB_PLACEMENT_UNIT } from './podcastSplitConfig.js';

export class PodcastLanePlacementDrag {
  /**
   * @param {import('./podcastSplitLane.js').PodcastLane} lane
   * @param {{ onChange?: (placement: object) => void }} [opts]
   */
  constructor(lane, opts = {}) {
    this.lane = lane;
    this.onChange = opts.onChange || (() => {});
    this.enabled = true;
    this._el = null;
    this._dragging = false;
    this._rotating = false;
    this._raycaster = new THREE.Raycaster();
    this._ndc = new THREE.Vector2();
    this._plane = new THREE.Plane();
    this._hit = new THREE.Vector3();
    this._lastHit = new THREE.Vector3();
    this._onDown = this._onDown.bind(this);
    this._onMove = this._onMove.bind(this);
    this._onUp = this._onUp.bind(this);
    this._onWheel = this._onWheel.bind(this);
  }

  attach(viewEl) {
    this.detach();
    this._el = viewEl;
    viewEl.classList.add('lane-drag');
    const target = viewEl.querySelector('canvas.lane-gl') || viewEl.querySelector('canvas:last-of-type') || viewEl;
    target.addEventListener('pointerdown', this._onDown);
    target.addEventListener('wheel', this._onWheel, { passive: false });
    target.addEventListener('contextmenu', (this._noMenu = (e) => e.preventDefault()));
    window.addEventListener('pointermove', this._onMove);
    window.addEventListener('pointerup', this._onUp);
    window.addEventListener('pointercancel', this._onUp);
  }

  detach() {
    if (!this._el) return;
    const target =
      this._el.querySelector('canvas.lane-gl') || this._el.querySelector('canvas:last-of-type') || this._el;
    target.removeEventListener('pointerdown', this._onDown);
    target.removeEventListener('wheel', this._onWheel);
    target.removeEventListener('contextmenu', this._noMenu);
    this._el.classList.remove('lane-drag');
    this._el = null;
    window.removeEventListener('pointermove', this._onMove);
    window.removeEventListener('pointerup', this._onUp);
    window.removeEventListener('pointercancel', this._onUp);
    this._dragging = false;
    this._rotating = false;
  }

  _canvasTarget() {
    return (
      this._el?.querySelector('canvas.lane-gl') ||
      this._el?.querySelector('canvas:last-of-type') ||
      this._el
    );
  }

  _ndcFromEvent(e) {
    const canvas = this._canvasTarget();
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return null;
    this._ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    if (this.lane._mirrorFlip) this._ndc.x = -this._ndc.x;
    this._ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    return this._ndc;
  }

  _anchorPlane() {
    const lane = this.lane;
    const cam = lane.camera;
    // Plane through the model (camera-facing): works for tracked, overlay and manual poses.
    const g = lane.modelPivot ?? lane.trackRig ?? lane.faceAnchor?.group;
    if (!cam || !g) return null;
    g.updateWorldMatrix(true, false);
    const normal = new THREE.Vector3(0, 0, -1).transformDirection(cam.matrixWorld);
    const point = new THREE.Vector3().setFromMatrixPosition(g.matrixWorld);
    this._plane.setFromNormalAndCoplanarPoint(normal, point);
    return this._plane;
  }

  _rayHit(e) {
    const ndc = this._ndcFromEvent(e);
    const cam = this.lane.camera;
    if (!ndc || !cam) return null;
    this._raycaster.setFromCamera(ndc, cam);
    const plane = this._anchorPlane();
    if (!plane) return null;
    return this._raycaster.ray.intersectPlane(plane, this._hit) ? this._hit.clone() : null;
  }

  _onDown(e) {
    if (!this.enabled || !this.lane.modelLoaded) return;
    if (e.button !== 0 && e.button !== 2) return;
    const target = this._canvasTarget();
    if (!target) return;
    e.preventDefault();
    target.setPointerCapture?.(e.pointerId);
    let hit = this._rayHit(e);
    if (!hit && this.lane.hub) {
      hit = new THREE.Vector3(0, 0, -0.48);
      this._dragging = e.button === 0 && !e.shiftKey;
      this._rotating = e.button === 2 || e.shiftKey;
      this._lastHit.copy(hit);
      target.style.cursor = 'grabbing';
      return;
    }
    if (!hit) return;
    if (e.button === 2 || e.shiftKey) {
      this._rotating = true;
      this._dragging = false;
    } else {
      this._dragging = true;
      this._rotating = false;
    }
    this._lastHit.copy(hit);
    target.style.cursor = 'grabbing';
  }

  _onMove(e) {
    if (!this._dragging && !this._rotating) return;
    const hit = this._rayHit(e);
    if (!hit) return;
    const p = this.lane.settings.placement;
    const delta = hit.clone().sub(this._lastHit);
    this._lastHit.copy(hit);
    const overlay = this.lane.isOverlayPose();
    const rotK = overlay ? 40 : 120;
    if (this._rotating) {
      p.rotY += delta.x * rotK;
      p.rotX += delta.y * rotK;
    } else if (overlay) {
      // Overlay placement is metres * HUB_PLACEMENT_UNIT (x also * 2.8): follow the pointer 1:1.
      const metres = 1 / this.lane.overlayWorldPerMetre();
      p.posX += (delta.x * metres) / (HUB_PLACEMENT_UNIT * 2.8);
      p.posY += (delta.y * metres) / HUB_PLACEMENT_UNIT;
    } else {
      // Tracked: placement is in face widths; the rig's local axes may be mirrored by the tracking settings.
      const { perUnit, signX, signY } = this.lane.trackedDragUnits();
      p.posX += (delta.x * signX) / perUnit;
      p.posY += (delta.y * signY) / perUnit;
    }
    this.lane.applySettings();
    this.onChange(p);
  }

  _onUp(e) {
    if (!this._dragging && !this._rotating) return;
    this._dragging = false;
    this._rotating = false;
    const target = this._canvasTarget();
    if (target) {
      target.releasePointerCapture?.(e.pointerId);
      target.style.cursor = 'grab';
    }
  }

  _onWheel(e) {
    if (!this.enabled || !this.lane.modelLoaded) return;
    e.preventDefault();
    const p = this.lane.settings.placement;
    const step = e.deltaY > 0 ? -1 : 1;
    if (e.altKey) {
      p.posZ += step * 0.15;
    } else if (e.ctrlKey) {
      p.rotZ += step * 5;
    } else {
      p.scaleMul = Math.min(10, Math.max(0.1, (p.scaleMul || 1) + step * 0.05));
    }
    this.lane.applySettings();
    this.onChange(p);
  }
}