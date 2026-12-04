import { AfterViewInit, Component, ElementRef, NgZone, OnDestroy, ViewChild, inject, signal } from '@angular/core';
import Globe, { type GlobeInstance } from 'globe.gl';
import type { Feature, FeatureCollection, Geometry, Point } from 'geojson';

type SourceId = 'ign' | 'usgs' | 'emsc';
type Properties = {
  mag: number | null; place: string; time: number; updated: number;
  country_name?: string | null; country_id?: string | null; source?: SourceId | string | null;
};
type Events = FeatureCollection<Point, Properties> & {
  metadata?: {
    generated?: number; mode?: string; last_ingestion?: number | null; count?: number;
    truncated?: boolean; limit?: number; offset?: number; source?: string; url?: string;
    fuentes?: string[]; fuentes_error?: { id: string; detalle: string }[];
  };
};
type Config = {
  mode: 'demo' | 'api'; apiUrl: string; refreshMs: number; skipNgrokWarning: boolean;
};
type CountryOption = { country_id: string; name_es: string; subregion: string | null };
type Bucket = { etiqueta: string; total: number };
type Stats = {
  periodo: { start: string; end: string; unidad: string };
  filtros: { min_mag: number | null; country_id: string | null; subregion: string | null };
  total: number;
  sin_valor: { magnitud: number; profundidad: number; pais: number };
  ventanas: { inicio: string; fin: string; total: number }[];
  por_pais: { country_id: string | null; nombre: string; total: number }[];
  magnitud: { nulos: number; denominador: number; media: number | null; tramos: Bucket[] };
  profundidad: { nulos: number; denominador: number; media: number | null; unidad: string; tramos: Bucket[] };
  comparacion: {
    reciente: { inicio: string; fin: string; total: number; etiqueta: string };
    historico: { anio: number; dias: number; total: number; media_diaria: number };
    corte_magnitud: number;
    corte_forzado_a_4: boolean;
    country_id: string | null;
    subregion: string | null;
    variacion_porcentual: number | null;
    aviso: string;
  };
};
type TableRow = { id: string; time: string; mag: string; depth: string; country: string; place: string; source: string };
type MandoDatos = {
  ahora: number;
  calidad: {
    vivos: number; campos_llenos: number; en_cuarentena: number; pasaron: number;
    con_version: number; revisados: number; paises_mundo: number; paises_con_sismo: number;
  } | null;
  eventos: unknown[];
  catalogo: unknown[] | null;
  catalogo_estado?: string;
  fuentes: { fuente: string; t: number; n: number }[];
  cuarentena: { motivo: string; n: number }[];
};
type QuakePoint = {
  lat: number;
  lng: number;
  /** Radio base en grados; se escala con el zoom de la cámara. */
  baseRadius: number;
  color: string;
  place: string;
  mag: string;
  depth: string;
  time: string;
  country: string;
  source: string;
  id: string;
  label: string;
};

type MandoWindow = Window & {
  Plotly?: { react: (gd: HTMLElement, data: unknown, layout: unknown, config: unknown) => Promise<unknown> };
  montarMando?: (gd: HTMLElement, datos: MandoDatos) => Promise<void>;
};
const SOURCE_LABEL: Record<SourceId, string> = { ign: 'IGN', usgs: 'USGS', emsc: 'EMSC' };
const EARTH_NIGHT = 'https://cdn.jsdelivr.net/npm/three-globe/example/img/earth-night.jpg';
const EARTH_TOPO = 'https://cdn.jsdelivr.net/npm/three-globe/example/img/earth-topology.png';
const NIGHT_SKY = 'https://cdn.jsdelivr.net/npm/three-globe/example/img/night-sky.png';
const CACHE_KEY = 'observatorio-sismico-cache-v1';
const CACHE_MAX_FEATURES = 800;

type CountryLabel = { lat: number; lng: number; name: string };
type CountryProps = { NAME_ES?: string; ADMIN?: string; ADM0_A3?: string };
/** Catálogo para asignar país por punto en polígono (incluye margen de costa). */
type CountryShape = { country_id: string; name: string; area: number; polygons: number[][][][] };

/** Ray casting: ¿(lon, lat) dentro del anillo? */
function ringContains(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]?.[0];
    const yi = ring[i]?.[1];
    const xj = ring[j]?.[0];
    const yj = ring[j]?.[1];
    if (![xi, yi, xj, yj].every(Number.isFinite)) continue;
    const intersect = ((yi! > lat) !== (yj! > lat)) && (lon < ((xj! - xi!) * (lat - yi!)) / (yj! - yi!) + xi!);
    if (intersect) inside = !inside;
  }
  return inside;
}

function polygonContains(lon: number, lat: number, rings: number[][][]): boolean {
  if (!rings.length || !ringContains(lon, lat, rings[0])) return false;
  for (let h = 1; h < rings.length; h++) {
    if (ringContains(lon, lat, rings[h])) return false;
  }
  return true;
}

function geometryPolygons(geometry: Geometry): number[][][][] {
  if (geometry.type === 'Polygon') return [geometry.coordinates];
  if (geometry.type === 'MultiPolygon') return geometry.coordinates;
  return [];
}

function geometryArea(geometry: Geometry): number {
  let total = 0;
  for (const poly of geometryPolygons(geometry)) {
    const c = ringCentroid(poly[0] ?? []);
    if (c) total += c.area;
  }
  return total;
}

/** Centroide aproximado del anillo exterior (para etiquetas siempre visibles). */
function ringCentroid(ring: number[][]): { lat: number; lng: number; area: number } | null {
  if (!ring || ring.length < 3) return null;
  let area = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x0, y0] = ring[j];
    const [x1, y1] = ring[i];
    if (![x0, y0, x1, y1].every(Number.isFinite)) continue;
    const cross = x0 * y1 - x1 * y0;
    area += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  if (Math.abs(area) < 1e-12) {
    const lon = ring.reduce((s, p) => s + p[0], 0) / ring.length;
    const lat = ring.reduce((s, p) => s + p[1], 0) / ring.length;
    return Number.isFinite(lon) && Number.isFinite(lat) ? { lat, lng: lon, area: 0 } : null;
  }
  area *= 0.5;
  return { lng: cx / (6 * area), lat: cy / (6 * area), area: Math.abs(area) };
}

function featureLabelPoint(geometry: Geometry): { lat: number; lng: number } | null {
  const rings: number[][][] = [];
  if (geometry.type === 'Polygon') rings.push(geometry.coordinates[0]);
  else if (geometry.type === 'MultiPolygon') {
    for (const poly of geometry.coordinates) rings.push(poly[0]);
  } else return null;
  let best: { lat: number; lng: number; area: number } | null = null;
  for (const ring of rings) {
    const c = ringCentroid(ring);
    if (!c) continue;
    if (!best || c.area > best.area) best = c;
  }
  return best ? { lat: best.lat, lng: best.lng } : null;
}

type SourceCache = {
  version: 1;
  savedAt: number;
  sources: Partial<Record<SourceId, Events>>;
  stats?: Stats | null;
};

@Component({
  selector: 'app-root', standalone: true, imports: [],
  templateUrl: './app.component.html', styleUrl: './app.component.css'
})
export class AppComponent implements AfterViewInit, OnDestroy {
  @ViewChild('globeHost', { static: true }) private globeHost!: ElementRef<HTMLDivElement>;
  @ViewChild('mandoHost') private mandoHost?: ElementRef<HTMLDivElement>;
  private readonly zone = inject(NgZone);

  readonly mode = signal('Cargando configuración');
  readonly status = signal('Preparando el globo…');
  readonly lastRead = signal('Sin lectura');
  readonly generated = signal('Sin información');
  readonly ingestion = signal('Sin información');
  readonly ingestionWarning = signal('');
  readonly count = signal(0);
  readonly omitted = signal(0);
  readonly countriesStatus = signal('Cargando catálogo');
  readonly filterStart = signal('');
  readonly filterEnd = signal('');
  readonly filterMag = signal('');
  readonly filterCountry = signal('');
  readonly filterRegion = signal('');
  readonly sourceIgn = signal(true);
  readonly sourceUsgs = signal(true);
  readonly sourceEmsc = signal(true);
  readonly sourceStatus = signal('');
  readonly countries = signal<CountryOption[]>([]);
  readonly stats = signal<Stats | null>(null);
  readonly tableRows = signal<TableRow[]>([]);
  readonly truncated = signal(false);
  readonly resultCount = signal(0);
  readonly offset = signal(0);
  readonly reproduction = signal(false);
  readonly selected = signal<QuakePoint | null>(null);
  readonly autoRotate = signal(true);
  readonly cacheNotice = signal('');
  readonly vista = signal<'globo' | 'mando'>('globo');
  readonly mandoEstado = signal('');
  private mandoDatos: MandoDatos | null = null;
  private leyendoMando = false;
  private reintentosCatalogo = 0;

  private globe?: GlobeInstance;
  private timer?: ReturnType<typeof setTimeout>;
  private resumeRotateTimer?: ReturnType<typeof setTimeout>;
  private controller = new AbortController();
  private destroyed = false;
  private activeConfig?: Config;
  private resizeObserver?: ResizeObserver;
  /** 1 = alejados; al acercar baja para que los puntos cercanos no se solapen. */
  private radiusScale = 1;
  private radiusRaf = 0;
  private readonly onControlsChange = (): void => this.scheduleRadiusScale();
  /** Países con margen de costa 25 km; mismo criterio que el consumidor/API. */
  private countryShapes: CountryShape[] = [];

  async ngAfterViewInit(): Promise<void> {
    this.vista.set(location.hash === '#mando' ? 'mando' : 'globo');
    window.addEventListener('hashchange', this.alCambiarHash);
    window.addEventListener('popstate', this.alCambiarHash);
    this.initGlobe();
    await Promise.all([this.loadCountryBorders(), this.loadCountryCatalog()]);
    try {
      const config = await this.readJson<Config>('config.json');
      if (!['demo', 'api'].includes(config.mode)) throw new Error('Modo inválido');
      this.activeConfig = config;
      this.mode.set(config.mode === 'demo' ? 'DEMOSTRACIÓN · datos ficticios' : 'API · /api/eventos (pipeline) y fuentes en vivo');
      if (config.mode === 'api') {
        const headers: Record<string, string> = {};
        if (config.skipNgrokWarning) headers['ngrok-skip-browser-warning'] = '1';
        try {
          this.countries.set(await this.readJson<CountryOption[]>(`${config.apiUrl.replace(/\/$/, '')}/api/paises`, headers));
          this.countriesStatus.set('Fronteras en el globo · catálogo de filtros cargado');
        } catch {
          this.countries.set([]);
          this.countriesStatus.set('Fronteras en el globo · catálogo de filtros no disponible');
        }
      } else {
        this.countriesStatus.set('Fronteras en el globo · modo demo');
      }
      await this.refresh(config);
    } catch {
      this.status.set('Error: revisa public/config.json');
    }
  }

  /** Contornos Natural Earth 1:110m + nombres siempre visibles (sin hover). */
  private async loadCountryBorders(): Promise<void> {
    if (!this.globe) return;
    try {
      const collection = await this.readJson<FeatureCollection<Geometry, CountryProps>>('datos/paises.geojson');
      const features = (collection.features ?? []).filter(
        (feature): feature is Feature<Geometry, CountryProps> =>
          Boolean(feature?.geometry) && (feature.geometry.type === 'Polygon' || feature.geometry.type === 'MultiPolygon')
      );
      const labels: CountryLabel[] = [];
      for (const feature of features) {
        // Inglés (ADMIN): la fuente por defecto del globo no pinta bien ñ/tildes de NAME_ES.
        const name = feature.properties?.ADMIN ?? feature.properties?.NAME_ES;
        if (!name) continue;
        const point = featureLabelPoint(feature.geometry);
        if (!point) continue;
        labels.push({ ...point, name });
      }
      this.globe
        .polygonsData(features)
        .polygonGeoJsonGeometry('geometry')
        .polygonCapColor(() => 'rgba(0, 0, 0, 0)')
        .polygonSideColor(() => 'rgba(0, 0, 0, 0)')
        .polygonStrokeColor(() => 'rgba(186, 210, 230, 0.72)')
        .polygonAltitude(0.004)
        .polygonCapCurvatureResolution(4)
        .polygonsTransitionDuration(0)
        .labelsData(labels)
        .labelLat('lat')
        .labelLng('lng')
        .labelText('name')
        .labelColor(() => 'rgba(226, 236, 248, 0.92)')
        .labelSize(0.35)
        .labelDotRadius(0)
        .labelAltitude(0.012)
        .labelResolution(3)
        .labelsTransitionDuration(0);
    } catch {
      this.countriesStatus.set('No se pudieron cargar las fronteras del globo');
    }
  }

  /** Catálogo con margen costero para mapear sismos sin país (IGN/USGS/EMSC). */
  private async loadCountryCatalog(): Promise<void> {
    try {
      const collection = await this.readJson<FeatureCollection<Geometry, CountryProps>>('datos/paises-costa.geojson');
      const shapes: CountryShape[] = [];
      for (const feature of collection.features ?? []) {
        const id = feature.properties?.ADM0_A3;
        const name = feature.properties?.ADMIN ?? feature.properties?.NAME_ES;
        if (!id || !name || !feature.geometry) continue;
        const polygons = geometryPolygons(feature.geometry);
        if (!polygons.length) continue;
        shapes.push({ country_id: id, name, area: geometryArea(feature.geometry), polygons });
      }
      // Si hay solape, gana el de menor área (igual que pipeline/paises.py).
      shapes.sort((a, b) => a.area - b.area || a.country_id.localeCompare(b.country_id));
      this.countryShapes = shapes;
    } catch {
      this.countryShapes = [];
    }
  }

  /** Si la fuente no trae país y el punto cae dentro de una frontera, lo asigna. */
  private assignCountryIfMissing(properties: Properties, lon: number, lat: number): Properties {
    if (properties.country_id) return properties;
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
      return { ...properties, country_id: null, country_name: properties.country_name ?? null };
    }
    for (const shape of this.countryShapes) {
      for (const poly of shape.polygons) {
        if (polygonContains(lon, lat, poly)) {
          return { ...properties, country_id: shape.country_id, country_name: shape.name };
        }
      }
    }
    return { ...properties, country_id: null, country_name: properties.country_name ?? null };
  }

  private withAssignedCountry(feature: Feature<Point, Properties>): Feature<Point, Properties> {
    const coords = feature.geometry?.type === 'Point' ? feature.geometry.coordinates : [];
    const lon = coords[0];
    const lat = coords[1];
    const properties = this.assignCountryIfMissing(
      { ...(feature.properties ?? { mag: null, place: 'Sin descripción', time: 0, updated: 0 }) },
      lon,
      lat
    );
    return { ...feature, properties };
  }

  private initGlobe(): void {
    const host = this.globeHost.nativeElement;
    this.globe = new Globe(host, { animateIn: true })
      .globeImageUrl(EARTH_NIGHT)
      .bumpImageUrl(EARTH_TOPO)
      .backgroundImageUrl(NIGHT_SKY)
      .showAtmosphere(true)
      .atmosphereColor('#4f8cff')
      .atmosphereAltitude(0.18)
      .pointsData([])
      .pointLat('lat')
      .pointLng('lng')
      // Por encima de fronteras (0.004) y etiquetas (0.012) para que el clic no lo robe el polígono.
      .pointAltitude(0.015)
      .pointRadius((d: object) => (d as QuakePoint).baseRadius * this.radiusScale)
      .pointColor('color')
      .pointLabel('label')
      .pointsMerge(false)
      .pointsTransitionDuration(0)
      .ringsData([])
      .ringLat('lat')
      .ringLng('lng')
      .ringColor((d: object) => (d as QuakePoint).color)
      .ringMaxRadius(() => 0.55 + this.radiusScale * 2.25)
      .ringPropagationSpeed(1.4)
      .ringRepeatPeriod(1400)
      .onPointClick((point) => {
        this.zone.run(() => {
          this.pauseAutoRotate();
          this.selected.set(point as QuakePoint);
        });
      })
      .onGlobeClick(() => this.zone.run(() => this.selected.set(null)));

    const controls = this.globe.controls();
    controls.autoRotate = true;
    controls.autoRotateSpeed = 0.45;
    controls.enableDamping = true;
    controls.minDistance = 120;
    controls.maxDistance = 500;
    controls.addEventListener('change', this.onControlsChange);
    this.applyRadiusScale();

    const pause = (): void => this.zone.run(() => this.pauseAutoRotate());
    host.addEventListener('pointerdown', pause);
    host.addEventListener('wheel', pause, { passive: true });
    host.addEventListener('touchstart', pause, { passive: true });

    this.zone.runOutsideAngular(() => {
      this.resizeGlobe();
      this.resizeObserver = new ResizeObserver(() => this.resizeGlobe());
      this.resizeObserver.observe(host);
    });
  }

  private scheduleRadiusScale(): void {
    if (this.radiusRaf || this.destroyed) return;
    this.radiusRaf = requestAnimationFrame(() => {
      this.radiusRaf = 0;
      this.applyRadiusScale();
    });
  }

  /** Acercar cámara → puntos más pequeños (menos solape); alejar → tamaño completo. */
  private applyRadiusScale(): void {
    if (!this.globe || this.destroyed) return;
    const controls = this.globe.controls();
    const min = controls.minDistance;
    const max = controls.maxDistance;
    const distance = controls.getDistance();
    const t = Math.min(1, Math.max(0, (distance - min) / Math.max(1, max - min)));
    // Zoom máximo (cerca): ~15 % del radio base; zoom mínimo (lejos): 100 %.
    // Suave (ease-out): se reduce poco a poco al acercar, sin un salto brusco.
    const eased = 1 - Math.pow(1 - t, 1.35);
    this.radiusScale = 0.15 + eased * 0.85;
    // Reaplicar accessors para que three-globe regenere la geometría.
    this.globe
      .pointRadius((d: object) => (d as QuakePoint).baseRadius * this.radiusScale)
      .ringMaxRadius(0.55 + this.radiusScale * 2.25);
  }

  private resizeGlobe(): void {
    if (!this.globe || this.destroyed) return;
    const host = this.globeHost.nativeElement;
    const width = Math.max(320, host.clientWidth);
    const height = Math.max(360, host.clientHeight);
    this.globe.width(width).height(height);
  }

  private pauseAutoRotate(): void {
    if (!this.globe) return;
    const controls = this.globe.controls();
    controls.autoRotate = false;
    this.autoRotate.set(false);
    clearTimeout(this.resumeRotateTimer);
    this.resumeRotateTimer = setTimeout(() => {
      if (this.destroyed || !this.globe) return;
      this.globe.controls().autoRotate = true;
      this.autoRotate.set(true);
    }, 8000);
  }

  toggleAutoRotate(): void {
    if (!this.globe) return;
    const next = !this.globe.controls().autoRotate;
    this.globe.controls().autoRotate = next;
    this.autoRotate.set(next);
    clearTimeout(this.resumeRotateTimer);
  }

  clearSelection(): void {
    this.selected.set(null);
  }

  private async readJson<T>(
    url: string,
    headers: Record<string, string> = {},
    timeoutMs = 90000,
    retries = 1,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await fetch(url, {
          headers,
          cache: 'no-store',
          signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(timeoutMs)]),
        });
        if (!response.ok) {
          if (response.status >= 500 && attempt < retries) {
            await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
            continue;
          }
          throw new Error(`HTTP ${response.status}`);
        }
        return response.json() as Promise<T>;
      } catch (error) {
        lastError = error;
        if (this.controller.signal.aborted || attempt >= retries) break;
        await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
      }
    }
    throw lastError instanceof Error ? lastError : new Error('No se pudo leer JSON');
  }

  selectedSources(): SourceId[] {
    const selected: SourceId[] = [];
    if (this.sourceIgn()) selected.push('ign');
    if (this.sourceUsgs()) selected.push('usgs');
    if (this.sourceEmsc()) selected.push('emsc');
    return selected;
  }

  toggleSource(source: SourceId, checked: boolean): void {
    if (source === 'ign') this.sourceIgn.set(checked);
    if (source === 'usgs') this.sourceUsgs.set(checked);
    if (source === 'emsc') this.sourceEmsc.set(checked);
    this.offset.set(0);
    if (this.activeConfig) void this.refresh(this.activeConfig);
  }

  sourceChecked(event: Event): boolean {
    return (event.target as HTMLInputElement).checked;
  }

  mostrarVista(vista: 'globo' | 'mando', event?: Event): void {
    event?.preventDefault();
    this.vista.set(vista);
    const hash = vista === 'mando' ? '#mando' : '#globo';
    if (location.hash !== hash) history.pushState(null, '', hash);
    if (vista === 'mando') void this.cargarMando();
  }

  private readonly alCambiarHash = (): void => {
    const vista = location.hash === '#mando' ? 'mando' : 'globo';
    this.vista.set(vista);
    if (vista === 'mando') void this.cargarMando();
  };

  private script(src: string, listo: () => boolean): Promise<void> {
    if (listo()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error(src));
      document.head.appendChild(script);
    });
  }

  private async pintarMando(): Promise<void> {
    const host = this.mandoHost?.nativeElement;
    if (!host || !this.mandoDatos || this.vista() !== 'mando' || this.destroyed) return;
    await this.script('https://cdn.plot.ly/plotly-4.1.1.min.js', () => Boolean((window as MandoWindow).Plotly));
    await this.script('mando-figura.js', () => Boolean((window as MandoWindow).montarMando));
    if (this.destroyed || this.vista() !== 'mando' || host !== this.mandoHost?.nativeElement) return;
    if (!host.classList.contains('js-plotly-plot')) host.textContent = 'Cargando centro de mando…';
    await (window as MandoWindow).montarMando?.(host, this.mandoDatos);
  }

  private async cargarMando(): Promise<void> {
    const config = this.activeConfig;
    if (!config || config.mode !== 'api') {
      this.mandoEstado.set('El centro de mando lee la API en vivo.');
      return;
    }
    if (this.mandoDatos) {
      const host = this.mandoHost?.nativeElement;
      if (host && !host.classList.contains('js-plotly-plot')) setTimeout(() => void this.pintarMando(), 0);
      return;
    }
    if (this.leyendoMando) return;
    const headers: Record<string, string> = {};
    if (config.skipNgrokWarning) headers['ngrok-skip-browser-warning'] = '1';
    this.leyendoMando = true;
    try {
      const data = await this.readJson<MandoDatos>(`${config.apiUrl.replace(/\/$/, '')}/api/mando`, headers, 120000);
      if (this.destroyed) return;
      this.mandoDatos = data;
      this.mandoEstado.set('');
      setTimeout(() => void this.pintarMando(), 0);
      if (data.catalogo == null && data.catalogo_estado === 'pendiente' && this.reintentosCatalogo < 8) {
        this.reintentosCatalogo += 1;
        setTimeout(() => {
          this.mandoDatos = null;
          void this.cargarMando();
        }, 8000);
      }
    } catch {
      if (this.destroyed) return;
      this.mandoEstado.set('No se pudo cargar el centro de mando. Si el despliegue acaba de salir, espera un minuto y recarga.');
    } finally {
      this.leyendoMando = false;
    }
  }

  private async refresh(config: Config): Promise<void> {
    clearTimeout(this.timer);
    if (this.vista() === 'mando') void this.cargarMando();
    try {
      const base = config.apiUrl.replace(/\/$/, '');
      const headers: Record<string, string> = {};
      if (config.mode === 'api' && config.skipNgrokWarning) headers['ngrok-skip-browser-warning'] = '1';

      let data: Events;
      let usedCache = false;
      if (config.mode === 'demo') {
        data = await this.readJson<Events>('datos/terremotos-demo.geojson', headers);
        this.sourceStatus.set('Modo demo: el filtro de fuentes no aplica');
        this.cacheNotice.set('');
      } else {
        const loaded = await this.loadPipelineEvents(base, headers);
        data = loaded.data;
        usedCache = loaded.usedCache;
      }

      if (this.destroyed) return;
      this.paintEvents(data, usedCache);

      if (config.mode === 'api') {
        try {
          const stats = await this.readJson<Stats>(`${base}/api/estadisticas${this.query(false)}`, headers);
          this.stats.set(stats);
          if (!this.reproduction()) this.saveStatsToCache(stats);
        } catch {
          const cachedStats = this.readCache()?.stats ?? null;
          if (cachedStats) {
            this.stats.set(cachedStats);
            if (!usedCache) {
              this.status.set('Eventos actualizados; estadísticas desde la última copia local (API no respondió).');
              return;
            }
          } else {
            this.stats.set(null);
            if (!this.reproduction() && !usedCache) {
              this.status.set('El globo se actualizó desde /api/eventos, pero las estadísticas del pipeline no respondieron.');
              return;
            }
          }
        }
      }
      if (usedCache) {
        this.status.set('API no disponible · mostrando la última copia guardada en el navegador');
      } else {
        this.status.set(config.mode === 'demo' ? 'Ejemplo estático: no representa actividad real' : 'API accesible · consulta completada');
      }
    } catch {
      if (this.destroyed) return;
      const cached = this.eventsFromCache(this.selectedSources());
      if (cached && cached.features.length > 0) {
        this.paintEvents(cached, true);
        const cachedStats = this.readCache()?.stats ?? null;
        if (cachedStats) this.stats.set(cachedStats);
        this.sourceStatus.set('Sin respuesta de la API · datos desde copia local');
        this.status.set('API no disponible · mostrando la última copia guardada en el navegador');
      } else {
        this.status.set('No se pudo actualizar y no hay copia local. Revisa API y CORS.');
      }
    } finally {
      if (!this.destroyed && config.mode === 'api') {
        this.timer = setTimeout(() => void this.refresh(config), Math.max(30000, Number(config.refreshMs) || 60000));
      }
    }
  }

  private paintEvents(data: Events, fromCache: boolean): void {
    if (data.type !== 'FeatureCollection' || !Array.isArray(data.features)) throw new Error('Se esperaba FeatureCollection');

    const points: QuakePoint[] = [];
    const rows: TableRow[] = [];
    let omitted = 0;

    for (const raw of data.features) {
      const feature = this.withAssignedCountry(raw as Feature<Point, Properties>);
      const p = feature.properties;
      const c = feature.geometry?.type === 'Point' ? feature.geometry.coordinates : [];
      const [lon, lat, depth] = c;
      const magnitude = p && typeof p.mag === 'number' && Number.isFinite(p.mag) ? p.mag : null;
      const depthOk = typeof depth === 'number' && Number.isFinite(depth);
      const source = (p?.source as string) || 'nd';
      const fuenteTxt = SOURCE_LABEL[source as SourceId] ?? (source === 'nd' ? 'ND' : String(source).toUpperCase());
      const place = p?.place ?? 'Sin descripción';
      const country = p?.country_name ?? 'Sin país asignado';
      const time = this.date(p?.time);
      const id = String(feature.id ?? 'ND');
      const magLabel = magnitude === null ? 'ND' : String(magnitude);
      const depthLabel = depthOk ? `${depth} km` : 'ND';

      rows.push({
        id, time, mag: magLabel, depth: depthOk ? String(depth) : 'ND', country, place, source: fuenteTxt,
      });

      if (!p || !Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) {
        omitted++;
        continue;
      }

      const color = !depthOk ? '#94a3b8' : depth < 70 ? '#f5c542' : depth < 300 ? '#ff6b3d' : '#a78bfa';
      const baseRadius = magnitude === null ? 0.38 : Math.max(0.32, Math.min(1.35, 0.32 + (magnitude + 1) * 0.12));
      points.push({
        lat, lng: lon, baseRadius, color, place,
        mag: magLabel, depth: depthLabel, time, country, source: fuenteTxt, id,
        label: `${place}\nMag ${magLabel} · ${depthLabel}`,
      });
    }

    this.applyRadiusScale();
    this.globe?.pointsData(points);
    const rings = [...points]
      .sort((a, b) => Number(b.mag === 'ND' ? -1 : b.mag) - Number(a.mag === 'ND' ? -1 : a.mag))
      .slice(0, Math.min(40, points.length));
    this.globe?.ringsData(rings);

    this.count.set(points.length);
    this.omitted.set(omitted);
    this.tableRows.set(rows);
    this.truncated.set(Boolean(data.metadata?.truncated));
    this.resultCount.set(data.metadata?.count ?? points.length);
    this.lastRead.set(fromCache ? this.cacheSavedLabel() : new Date().toISOString());
    this.generated.set(this.date(data.metadata?.generated));
    this.ingestion.set(this.date(data.metadata?.last_ingestion));
    const ingestedAt = data.metadata?.last_ingestion;
    const ingestaVieja = typeof ingestedAt === 'number' && Number.isFinite(ingestedAt) && Date.now() - ingestedAt > 5 * 60 * 1000;
    this.ingestionWarning.set(ingestaVieja ? 'El productor parece parado: la última ingesta USGS supera 5 minutos, aunque la API responda.' : '');
    this.cacheNotice.set(fromCache
      ? `Copia local del ${this.cacheSavedLabel()} (API en Render apagada o sin respuesta).`
      : '');
  }

  /** Una sola lectura: el panel solo habla con `/api/eventos` (IGN/EMSC van por la API). */
  private async loadPipelineEvents(base: string, headers: Record<string, string>): Promise<{ data: Events; usedCache: boolean }> {
    const selected = this.selectedSources();
    const reproducing = this.reproduction();

    if (!reproducing && selected.length === 0) {
      this.sourceStatus.set('Ninguna fuente activa: marca USGS, IGN o EMSC');
      this.cacheNotice.set('');
      return {
        data: { type: 'FeatureCollection', metadata: { generated: Date.now(), count: 0, mode: 'live', fuentes: [] }, features: [] },
        usedCache: false,
      };
    }

    try {
      const data = await this.readJson<Events>(`${base}/api/eventos${this.query(true)}`, headers);
      if (data.type !== 'FeatureCollection' || !Array.isArray(data.features)) throw new Error('formato');
      this.saveSourceToCache('usgs', data);
      const features = data.features.map((feature) => {
        const properties = { ...(feature.properties ?? {}), source: feature.properties?.source ?? 'usgs' };
        return this.withAssignedCountry({ ...feature, properties } as Feature<Point, Properties>);
      });
      const ok = (data.metadata?.fuentes ?? selected).map((id) => SOURCE_LABEL[id as SourceId] ?? id);
      const failed = (data.metadata?.fuentes_error ?? []).map((item) => `${SOURCE_LABEL[item.id as SourceId] ?? item.id} (${item.detalle})`);
      this.sourceStatus.set([
        ok.length ? `/api/eventos: ${ok.join(', ')}` : '',
        failed.length ? `Sin datos: ${failed.join(', ')}` : '',
        reproducing ? 'modo replay' : '',
      ].filter(Boolean).join(' · ') || '/api/eventos');
      this.cacheNotice.set('');
      return {
        data: { ...data, features },
        usedCache: false,
      };
    } catch (error) {
      const fromDisk = this.readCache()?.sources?.usgs;
      if (fromDisk?.features?.length) {
        const features = fromDisk.features
          .map((feature) => {
            const properties = { ...(feature.properties ?? {}), source: feature.properties?.source ?? 'usgs' };
            return this.withAssignedCountry({ ...feature, properties } as Feature<Point, Properties>);
          })
          .filter((feature) => this.passesClientFilters(feature.properties))
          .filter((feature) => {
            if (reproducing) return true;
            const source = String(feature.properties?.source ?? 'usgs');
            return selected.includes(source as SourceId);
          });
        this.sourceStatus.set('Copia local de /api/eventos');
        return {
          data: {
            type: 'FeatureCollection',
            metadata: {
              generated: fromDisk.metadata?.generated ?? Date.now(),
              last_ingestion: fromDisk.metadata?.last_ingestion ?? null,
              count: features.length,
              mode: fromDisk.metadata?.mode ?? 'cache',
              truncated: true,
            },
            features,
          },
          usedCache: true,
        };
      }
      throw error instanceof Error ? error : new Error('No se pudo leer /api/eventos');
    }
  }

  private readCache(): SourceCache | null {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as SourceCache;
      if (parsed?.version !== 1 || typeof parsed.savedAt !== 'number') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private writeCache(next: SourceCache): void {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(next));
    } catch {
      // Cuota llena: recortar features y reintentar una vez.
      const trimmed: SourceCache = {
        ...next,
        sources: Object.fromEntries(
          Object.entries(next.sources).map(([key, value]) => [key, value ? this.trimEvents(value) : value])
        ) as SourceCache['sources'],
      };
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(trimmed));
      } catch {
        /* sin espacio: se conserva lo que ya hubiera */
      }
    }
  }

  private trimEvents(data: Events): Events {
    const features = [...(data.features ?? [])]
      .sort((a, b) => (Number(b.properties?.time) || 0) - (Number(a.properties?.time) || 0))
      .slice(0, CACHE_MAX_FEATURES);
    return {
      ...data,
      features,
      metadata: { ...data.metadata, count: features.length, truncated: true },
    };
  }

  private saveSourceToCache(source: SourceId, data: Events): void {
    const slim = this.trimEvents({
      type: 'FeatureCollection',
      metadata: {
        generated: data.metadata?.generated ?? Date.now(),
        count: data.features?.length ?? 0,
        source,
        mode: data.metadata?.mode,
        last_ingestion: data.metadata?.last_ingestion ?? null,
      },
      features: data.features ?? [],
    });
    const prev = this.readCache();
    this.writeCache({
      version: 1,
      savedAt: Date.now(),
      sources: { ...(prev?.sources ?? {}), [source]: slim },
      stats: prev?.stats ?? null,
    });
  }

  private saveStatsToCache(stats: Stats): void {
    const prev = this.readCache() ?? { version: 1 as const, savedAt: Date.now(), sources: {} };
    this.writeCache({ ...prev, savedAt: prev.savedAt || Date.now(), stats });
  }

  private eventsFromCache(selected: SourceId[]): Events | null {
    const cache = this.readCache();
    if (!cache) return null;
    const bags = selected
      .map((source) => ({ source, data: cache.sources[source] }))
      .filter((item): item is { source: SourceId; data: Events } => Boolean(item.data?.features?.length));
    if (bags.length === 0) return null;
    const features = bags.flatMap((item) => (item.data.features ?? []).map((feature) => {
      const properties = { ...(feature.properties ?? {}), source: feature.properties?.source ?? item.source };
      return this.withAssignedCountry({ ...feature, properties } as Feature<Point, Properties>);
    })).filter((feature) => this.passesClientFilters(feature.properties));
    return {
      type: 'FeatureCollection',
      metadata: { generated: cache.savedAt, count: features.length, mode: 'cache' },
      features,
    };
  }

  private cacheSavedLabel(): string {
    const savedAt = this.readCache()?.savedAt;
    if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return 'ND';
    return new Date(savedAt).toISOString();
  }

  private passesClientFilters(properties: Properties | null | undefined): boolean {
    if (!properties) return false;
    const minMag = this.filterMag() === '' ? null : Number(this.filterMag());
    if (minMag !== null && Number.isFinite(minMag)) {
      if (typeof properties.mag !== 'number' || !Number.isFinite(properties.mag) || properties.mag < minMag) return false;
    }
    const start = this.filterStart() ? Date.parse(this.asUtc(this.filterStart())) : null;
    const end = this.filterEnd() ? Date.parse(this.asUtc(this.filterEnd())) : null;
    const time = typeof properties.time === 'number' ? properties.time : null;
    if (start !== null && !Number.isNaN(start) && (time === null || time < start)) return false;
    if (end !== null && !Number.isNaN(end) && (time === null || time >= end)) return false;
    if (this.filterCountry()) {
      const wanted = this.filterCountry();
      if (wanted === 'sin-pais') {
        if (properties.country_id) return false;
      } else if (properties.country_id !== wanted) {
        return false;
      }
    }
    return true;
  }

  applyFilters(event: Event): void {
    event.preventDefault();
    this.offset.set(0);
    if (this.activeConfig) void this.refresh(this.activeConfig);
  }

  clearFilters(): void {
    this.filterStart.set(''); this.filterEnd.set(''); this.filterMag.set('');
    this.filterCountry.set(''); this.filterRegion.set('');
    this.sourceIgn.set(true); this.sourceUsgs.set(true); this.sourceEmsc.set(true);
    this.offset.set(0);
    if (this.activeConfig) void this.refresh(this.activeConfig);
  }

  changePage(direction: number): void {
    this.offset.update((value) => Math.max(0, value + direction));
    if (this.activeConfig) void this.refresh(this.activeConfig);
  }

  regions(): string[] {
    return [...new Set(this.countries().map((country) => country.subregion).filter((region): region is string => Boolean(region)))].sort();
  }

  windowBars(): { label: string; total: number }[] {
    const windows = this.stats()?.ventanas ?? [];
    if (windows.length <= 72) return windows.map((window) => ({ label: window.inicio.slice(0, 16), total: window.total }));
    const days = new Map<string, number>();
    for (const window of windows) days.set(window.inicio.slice(0, 10), (days.get(window.inicio.slice(0, 10)) ?? 0) + window.total);
    return [...days].map(([label, total]) => ({ label, total }));
  }

  countryBars(): { nombre: string; total: number }[] {
    const rows = this.stats()?.por_pais ?? [];
    const top = rows.slice(0, 12);
    const missing = rows.find((row) => row.country_id === null);
    if (missing && !top.some((row) => row.country_id === null)) top.push(missing);
    return top;
  }

  barWidth(total: number, rows: { total: number }[]): number {
    const max = rows.reduce((highest, row) => Math.max(highest, row.total), 0);
    return max === 0 ? 0 : Math.max(2, Math.round((total / max) * 100));
  }

  variation(): string {
    const value = this.stats()?.comparacion.variacion_porcentual;
    return value === null || value === undefined ? 'ND' : `${value.toFixed(1)} %`;
  }

  scopeLabel(): string {
    const stats = this.stats();
    if (!stats) return 'Mundial';
    if (stats.comparacion.country_id === 'sin-pais') return 'Sin país asignado';
    if (stats.comparacion.country_id) {
      return this.countries().find((country) => country.country_id === stats.comparacion.country_id)?.name_es ?? stats.comparacion.country_id;
    }
    return stats.comparacion.subregion ?? 'Mundial';
  }

  private query(withOffset: boolean): string {
    const params = new URLSearchParams();
    if (this.filterStart()) params.set('start', this.asUtc(this.filterStart()));
    if (this.filterEnd()) params.set('end', this.asUtc(this.filterEnd()));
    if (this.filterMag() !== '') params.set('min_mag', this.filterMag());
    if (this.filterCountry()) params.set('country_id', this.filterCountry());
    if (this.filterRegion()) params.set('subregion', this.filterRegion());
    if (this.reproduction()) {
      params.set('mode', 'replay');
      params.set('fuentes', 'usgs');
    } else {
      const selected = this.selectedSources();
      if (selected.length) params.set('fuentes', selected.join(','));
    }
    if (withOffset && this.offset() > 0) params.set('offset', String(this.offset()));
    const text = params.toString();
    return text ? `?${text}` : '';
  }

  private asUtc(value: string): string {
    return value.length === 16 ? `${value}:00Z` : `${value}Z`;
  }

  toggleReproduction(): void {
    this.reproduction.update((value) => !value);
    this.offset.set(0);
    if (this.activeConfig) void this.refresh(this.activeConfig);
  }

  inputValue(event: Event): string {
    return (event.target as HTMLInputElement | HTMLSelectElement).value;
  }

  private date(value: unknown): string {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'ND';
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? 'ND' : d.toISOString();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    window.removeEventListener('hashchange', this.alCambiarHash);
    window.removeEventListener('popstate', this.alCambiarHash);
    clearTimeout(this.timer);
    clearTimeout(this.resumeRotateTimer);
    cancelAnimationFrame(this.radiusRaf);
    this.globe?.controls().removeEventListener('change', this.onControlsChange);
    this.resizeObserver?.disconnect();
    this.controller.abort();
    const globe = this.globe as (GlobeInstance & { _destructor?: () => void }) | undefined;
    globe?._destructor?.();
    this.globe = undefined;
  }
}
