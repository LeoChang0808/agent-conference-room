"""Original code-native isometric office illustration; deterministic, no external assets."""
import math
import random
from html import escape

SX, SY, OX, OY = 37, 18.8, 544, 258
W, D = 14, 11.4
AGENTS = (("GPT", "dot", "Dot / GPT", "#e781a3"),
          ("Claude", "duet", "Claude Duet", "#d98a65"),
          ("Grok", "grok", "Grok Bot", "#a5b5d9"))
# The same physical routes are used in both directions. Waypoints follow open floor,
# avoid the desk tops, round table, bookcase and lounge, and end at existing chairs.
AGENT_ROUTES = {
    "GPT": ((3.47,3.39),(3.47,4.46),(2.80,5.12),(2.78,6.56),(3.21,6.97)),
    "Claude": ((6.91,3.39),(6.91,4.45),(5.02,4.85),(4.49,5.71)),
    "Grok": ((10.35,3.39),(10.35,4.58),(8.13,5.15),(7.15,5.90),(6.45,6.28),(6.00,6.84)),
}


# Sofa positions use separate cushions: west module, north-left and north-right.
# Branches begin at the existing workstation-aisle waypoint, then pass outside
# the sofa's east arm before entering from the open lounge side. They never cross
# the coffee table, conference table, desks, cushions or plant/lamp bases.
LOUNGE_ROUTES = {
    "GPT": ((3.47,4.46),(4.10,4.76),(12.42,4.76),(12.42,7.98),(11.92,7.98),(11.92,9.77),(9.65,9.77),(8.94,9.64)),
    "Claude": ((6.91,4.45),(7.50,4.76),(12.42,4.76),(12.42,7.98),(9.57,7.98),(9.57,7.15)),
    "Grok": ((10.35,4.58),(10.94,4.76),(12.42,4.76),(12.42,7.98),(11.42,7.98),(11.42,7.15)),
}


def avatar_art(key):
    if key == "dot":
        return '<path d="M22 24C14 7 27 2 35 17C44 0 53 10 49 25" fill="#eb84a7"/><circle cx="34" cy="38" r="25" fill="#e78aa9"/><path d="M9 39C4 5 64 5 59 39" fill="none" stroke="#181c25" stroke-width="5"/><rect x="4" y="31" width="10" height="19" rx="5" fill="#191d25"/><rect x="54" y="31" width="10" height="19" rx="5" fill="#191d25"/><path d="M21 39q5 5 10 0m7 0q5 5 10 0" stroke="#241f25" stroke-width="3" fill="none" stroke-linecap="round"/>'
    if key == "duet":
        return '<path class="duet-round-body" d="M29.7 12.1C43.7 12.1 54.6 20.4 57.3 31.6C60 42.7 50.4 55.8 36.1 56.4C24.3 56.9 12.5 45 11.6 34C10.3 22.2 17.2 12.5 29.7 12.1Z" fill="#d87756"/><path class="duet-open-loop" d="M8 41.4C15.5 46 25 37.6 28 29C31.4 20.8 23.2 22.2 21.1 30.4C17.9 42.6 27.6 45.6 36.4 39.2C46.6 31.9 46.7 23.2 40.2 25.8C33 28.7 31.9 39.6 39.9 43.3C49.2 47.3 56.6 42.2 61.8 36" fill="none" stroke="#181616" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>'
    return '<circle class="grok-round-body" cx="34" cy="34" r="30" fill="#08090b" stroke="#30353b" stroke-width=".5"/><g class="grok-open-eyes"><rect x="33.1" y="16.1" width="8" height="17" rx="4" transform="rotate(-35 37.1 24.6)" fill="#fff"/><rect x="48" y="9.5" width="6" height="15.2" rx="3" transform="rotate(-35 51 17.1)" fill="#fff"/></g>'


# Frameless vector cores have no premultiplied white background pixels.
# Existing local source PNGs remain private and untouched; Dot alone uses its PNG.
def avatar_core(key, prefix):
    if key == "dot":
        return avatar_art(key)+'<image href="/avatars/dot.png" width="68" height="68" preserveAspectRatio="xMidYMid meet"/>'
    return f'<g class="avatar-core" data-frameless="{key}" data-shape="round">'+avatar_art(key)+'</g>'


def animated_avatar(key, x, y, size, agent):
    # Native portrait remains the base. Brief eye-only overlays are SVG illustration,
    # not a modified image asset; fallback works with no native image installed.
    prefix=f"portrait-{agent}"
    if key == "dot":
        # The provided Dot art is naturally closed-eyed. Open the eyes using a
        # tiny same-image texture sample, and reveal the original on blink.
        patch=(f'<clipPath id="{prefix}-eyes"><ellipse cx="34" cy="36.5" rx="20" ry="8"/></clipPath>'
               f'<g class="avatar-eye-open" clip-path="url(#{prefix}-eyes)"><ellipse cx="34" cy="36.5" rx="20" ry="8" fill="#e78aa9"/>'
               f'<image href="/avatars/dot.png" x="0" y="-10" width="68" height="68" preserveAspectRatio="xMidYMid meet"/>'
               '<path d="M16.5 35q4.5-1 7.8-.2L25 39q-4-.7-8.5-4m35 0q-4.5-1-7.8-.2L43 39q4-.7 8.5-4" fill="#211d22"/><ellipse cx="26" cy="36.5" rx="3.8" ry="5.5" fill="#211d22"/><ellipse cx="42" cy="36.5" rx="3.8" ry="5.5" fill="#211d22"/></g>')
    elif key == "duet":
        # Draw the compressed double loop directly, without a white or orange
        # masking patch. Cross-fade complementary open and closed paths.
        patch=('<g class="avatar-eye-blink"><path d="M8 41.4C16 46 23 40 28.5 37.4C31.5 35.5 25 34 23 37.3C21 41.2 29 44 36.4 40C43.5 36.2 44.6 34.5 39.5 35.4C35.5 36.2 33 41 39.9 43.3C49.2 47.3 56.6 42.2 61.8 36" fill="none" stroke="#181616" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></g>')
    else:
        patch=('<g class="avatar-eye-blink"><path d="M33.6 24.9q3.6 2 7-1.1m7.4-5.8q3 1.6 6-1" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round"/></g>')
    return (f'<g class="avatar-portrait" transform="translate({x:.2f} {y:.2f}) scale({size/68:.4f})">'
            +avatar_core(key,prefix)+patch+'</g>')


def avatar_badge(key, occurrence="badge"):
    return (f'<svg class="native-avatar" viewBox="0 0 68 68" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">'
            + avatar_core(key,f"{occurrence}-{key}") + '</svg>')


class Office:
    def __init__(self):
        self.parts = []
        self.rng = random.Random(724)
    def add(self, s):
        self.parts.append(s)
    @staticmethod
    def p(x,y,z=0):
        return OX+SX*(x-y), OY+SY*(x+y)-z
    def poly(self, vertices, fill, stroke=None, extra=""):
        points=" ".join(f"{a:.1f},{b:.1f}" for a,b in (self.p(*v) for v in vertices))
        self.add(f'<polygon points="{points}" fill="{fill}"'+(f' stroke="{stroke}" stroke-width=".65" stroke-linejoin="round"' if stroke else "")+f' {extra}/>')
    def line(self,a,b,color,width=1,extra=""):
        x,y=self.p(*a);X,Y=self.p(*b)
        self.add(f'<path d="M{x:.1f} {y:.1f}L{X:.1f} {Y:.1f}" stroke="{color}" stroke-width="{width}" stroke-linecap="round" fill="none" {extra}/>')
    def slab(self,x,y,w,d,z,fill,stroke=None,extra=""):
        self.poly([(x,y,z),(x+w,y,z),(x+w,y+d,z),(x,y+d,z)],fill,stroke,extra)
    def box(self,x,y,w,d,z,h,top,left,right,stroke=None):
        if min(w,d,h)<=0:return
        self.poly([(x,y+d,z),(x+w,y+d,z),(x+w,y+d,z+h),(x,y+d,z+h)],left,stroke)
        self.poly([(x+w,y,z),(x+w,y+d,z),(x+w,y+d,z+h),(x+w,y,z+h)],right,stroke)
        self.slab(x,y,w,d,z+h,top,stroke)
    def circle(self,x,y,r,z,fill,stroke=None,extra=""):
        self.poly([(x+math.cos(i*math.tau/36)*r,y+math.sin(i*math.tau/36)*r,z) for i in range(36)],fill,stroke,extra)
    def ellipse(self,x,y,rx,ry,z,fill,stroke=None,extra=""):
        self.poly([(x+math.cos(i*math.tau/36)*rx,y+math.sin(i*math.tau/36)*ry,z) for i in range(36)],fill,stroke,extra)
    def shadow(self,x,y,w,d,opacity=.32):
        self.slab(x+.1,y+.1,w,d,.4,"#080d16",extra=f'opacity="{opacity}" filter="url(#softShadow)"')
    def wallleft(self,y,d,z,h,fill,stroke=None):
        self.poly([(.015,y,z),(.015,y+d,z),(.015,y+d,z+h),(.015,y,z+h)],fill,stroke)
    def wallright(self,x,w,z,h,fill,stroke=None,extra=""):
        self.poly([(x,.015,z),(x+w,.015,z),(x+w,.015,z+h),(x,.015,z+h)],fill,stroke,extra)
    def left_text(self,y,z,text,size=10,color="#c3d1e3",weight=500,ident=""):
        X,Y=self.p(.04,y,z)
        self.add(f'<text transform="matrix(1,-.508,0,1,{X:.1f},{Y:.1f})" font-size="{size}" font-weight="{weight}" fill="{color}" {ident}>{escape(text)}</text>')
    def right_text(self,x,z,text,size=10,color="#c3d1e3",weight=500):
        X,Y=self.p(x,.05,z)
        self.add(f'<text transform="matrix(1,.508,0,1,{X:.1f},{Y:.1f})" font-size="{size}" fill="{color}" font-weight="{weight}">{escape(text)}</text>')
    def start(self):
        self.add('''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1160 810" role="group" aria-label="深藍色等角辦公室，三個 AI 專屬工作站、會議桌與休憩區">
        <defs><linearGradient id="bgOffice" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#142638"/><stop offset=".58" stop-color="#071525"/><stop offset="1" stop-color="#050d1b"/></linearGradient>
        <linearGradient id="skyGlass" x1="0" y1="0" x2="0" y2="1"><stop id="office-sky-top" stop-color="#254d7c"/><stop id="office-sky-middle" offset=".62" stop-color="#79abc8"/><stop id="office-sky-bottom" offset="1" stop-color="#c8dce1"/></linearGradient>
        <linearGradient id="wallLeft" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#4c5364"/><stop offset="1" stop-color="#303a4e"/></linearGradient>
        <linearGradient id="monitorGlass" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#254969"/><stop offset="1" stop-color="#102539"/></linearGradient>
        <radialGradient id="warmLamp"><stop stop-color="#ffc57c" stop-opacity=".43"/><stop offset="1" stop-color="#ffc57c" stop-opacity="0"/></radialGradient>
        <radialGradient id="blueGlow"><stop stop-color="#61baf4" stop-opacity=".3"/><stop offset="1" stop-color="#61baf4" stop-opacity="0"/></radialGradient>
        <filter id="softShadow" x="-40%" y="-80%" width="180%" height="260%"><feGaussianBlur stdDeviation="4"/></filter>
        <filter id="roomSoft" x="-35%" y="-35%" width="170%" height="180%"><feGaussianBlur stdDeviation="13"/></filter>
        <linearGradient id="office-clear-cloud-near-fill" x2="0" y2="1">
          <stop stop-color="#e5ebeb" stop-opacity=".97" style="stop-color:color-mix(in srgb,#7992af,#e5ebeb var(--office-cloud-day,100%))"/>
          <stop offset=".37" stop-color="#cadde5" stop-opacity=".92" style="stop-color:color-mix(in srgb,#617c9b,#cadde5 var(--office-cloud-day,100%))"/>
          <stop offset=".72" stop-color="#abc6d9" stop-opacity=".75" style="stop-color:color-mix(in srgb,#526d8e,#abc6d9 var(--office-cloud-day,100%))"/>
          <stop offset="1" stop-color="#8bb9d2" stop-opacity=".26" style="stop-color:color-mix(in srgb,#426081,#8bb9d2 var(--office-cloud-day,100%))"/>
        </linearGradient>
        <linearGradient id="office-clear-cloud-far-fill" x2=".08" y2="1">
          <stop stop-color="#c0d7df" stop-opacity=".9" style="stop-color:color-mix(in srgb,#738eaa,#c0d7df var(--office-cloud-day,100%))"/>
          <stop offset=".48" stop-color="#a4c4d7" stop-opacity=".70" style="stop-color:color-mix(in srgb,#5e7a98,#a4c4d7 var(--office-cloud-day,100%))"/>
          <stop offset="1" stop-color="#8db7d0" stop-opacity=".18" style="stop-color:color-mix(in srgb,#486684,#8db7d0 var(--office-cloud-day,100%))"/>
        </linearGradient>
        <path id="office-clear-cloud-near-shape" d="M2 29C4 25 11 24 18 23C19 18 25 16 31 17C32 12 37 8 45 9C49 4 55 1 63 4C71 3 76 9 79 14C85 12 92 15 97 22C104 23 108 25 110 29C110 35 101 36 93 38C85 40 74 37 67 39C57 42 46 39 40 37C31 37 25 40 18 36C10 36 2 35 2 29Z"/>
        <clipPath id="office-clear-cloud-near-mask"><use href="#office-clear-cloud-near-shape"/></clipPath>
        <pattern id="office-rain-pattern" width="44" height="57" patternUnits="userSpaceOnUse"><path d="M5 5l-4 12m24 9l-4 12m18 6l-4 12" stroke="#c2dce9" stroke-width="1.3" stroke-linecap="round" opacity=".67"/></pattern>
        <pattern id="office-snow-pattern" width="52" height="64" patternUnits="userSpaceOnUse"><g fill="#f3f8fc" opacity=".85"><circle cx="7" cy="9" r="1.7"/><circle cx="38" cy="21" r="2.3"/><circle cx="19" cy="37" r="1.2"/><circle cx="45" cy="52" r="1.5"/><circle cx="4" cy="59" r="1.1"/></g></pattern>
        <style>
        #office-sky-top,#office-sky-middle,#office-sky-bottom{transition:stop-color 2s ease}
        .office-weather-layer,.office-snow-cap,.office-daylight,.office-city-light,.office-city-building{transition:opacity 1.8s ease,fill 1.8s ease}
        #office-clear-clouds{display:none}
        [data-office-weather="clear"] #office-clear-clouds{display:inline}
        #office-clear-cloud-near{transform:translate(305px,0)}
        #office-clear-cloud-far{transform:translate(505px,0)}
        @media(prefers-reduced-motion:no-preference){
          [data-office-weather="clear"]:not([data-office-reduced="true"]) .office-clear-cloud{
            animation:officeCloudDrift var(--drift-duration) linear var(--drift-delay) infinite
          }
          [data-office-weather="rain"]:not([data-office-reduced="true"]) #office-rain-motion{animation:officeRain .8s linear infinite}
          [data-office-weather="snow"]:not([data-office-reduced="true"]) #office-snow-motion{animation:officeSnow 6.5s linear infinite}
        }
        [data-office-hidden="true"] :is(.office-clear-cloud,#office-rain-motion,#office-snow-motion){animation-play-state:paused!important}
        [data-office-reduced="true"] :is(#office-sky-top,#office-sky-middle,#office-sky-bottom,.office-weather-layer,.office-snow-cap,.office-daylight,.office-city-light,.office-city-building){transition:none}
        [data-office-reduced="true"] [filter="url(#softShadow)"],
        [data-office-reduced="true"] [filter="url(#roomSoft)"]{filter:none}
        @keyframes officeCloudDrift{
          0%{transform:translate(0,0)}
          23%{transform:translateX(141px)}
          51%{transform:translateX(375px)}
          74%{transform:translateX(495px)}
          100%{transform:translateX(662px)}
        }
        @keyframes officeRain{to{transform:translate(-44px,57px)}}
        @keyframes officeSnow{to{transform:translate(52px,64px)}}
        </style>
        </defs>
        <rect width="1160" height="810" fill="url(#bgOffice)"/>
        <g opacity=".24" stroke="#263e53" stroke-width="1">''')
        for i in range(13):
            x=20+i*99
            self.add(f'<path d="M{x} 805L{x+560} 490" opacity=".30"/>')
        self.add('</g>')
    def architecture(self):
        self.poly([(0,-.1,-15),(W+.4,-.1,-15),(W+.4,D+.55,-15),(-.2,D+.55,-15)],"#000814",extra='opacity=".85" filter="url(#roomSoft)"')
        self.box(0,0,W,D,-17,17,"#b78251","#8e5633","#684731","#573e35")
        woods=["#c88b4e","#bd8146","#d69e5e","#cb9054","#e0a363","#b97a42","#c89151","#d49a56"]
        # Staggered planks with deterministic knots, bevels and fine grain.
        for row in range(34):
            y=row*D/34;dy=D/34
            x=-((row%3)*.59)
            while x<W:
                a=max(x,0);b=min(x+1.82,W)
                if b>a:
                    color=self.rng.choice(woods)
                    self.slab(a,y,b-a,dy,0.1,color,"#9b693e")
                    self.line((a+.025,y+.045,.2),(b-.025,y+.045,.2),"#f4c386",.48,extra='opacity=".48"')
                    if b-a>.55:
                        yy=y+dy*.64
                        start=a+self.rng.random()*.25
                        end=min(b-.05,start+.45+self.rng.random()*.66)
                        if end>start:self.line((start,yy,.3),(end,yy+.016,.3),"#94603e",.7,extra='opacity=".37"')
                        if self.rng.random()<.25:
                            self.ellipse(a+(b-a)*.52,y+dy*.5,.10,.03,.3,"#8a593d",extra='opacity=".30"')
                x+=1.82
        # Walls and capped edge trim.
        self.wallleft(0,D,0,213,"url(#wallLeft)","#243246")
        self.wallright(0,W,0,213,"#263b54","#1a2b42")
        self.poly([(0,0,213),(0,D,213),(-.08,D,219),(-.08,0,219)],"#748096")
        self.poly([(0,0,213),(W,0,213),(W,-.08,219),(0,-.08,219)],"#5c758c")
        self.poly([(0,D,0),(-.08,D,8),(-.08,D,219),(0,D,213)],"#171e2e")
        self.poly([(W,0,0),(W,-.08,8),(W,-.08,219),(W,0,213)],"#152338")
        self.wallleft(0,D,0,8,"#1e2939")
        # Full-height city windows, subtle reflected lights and skyline silhouettes.
        self.wallright(.25,W-.5,11,192,"#14243a","#101e31",extra='class="office-window-bounds"')
        self.wallright(.38,W-.76,20,179,"url(#skyGlass)")
        # Sky/window layers use the right wall's local plane; the clip confines
        # every decorative cloud, sun, star and precipitation particle to glass.
        # A separate RNG keeps the existing floor, skyline and furniture unchanged.
        gx,gy=self.p(.38,.015,199)
        width=(W-.76)*SX
        window_shear=f"{SY/SX:.6f}"
        self.add(f'<g transform="matrix(1,{window_shear},0,1,{gx:.2f},{gy:.2f})" aria-hidden="true" pointer-events="none"><clipPath id="office-window-clip"><rect width="{width:.2f}" height="179"/></clipPath><g clip-path="url(#office-window-clip)">')
        star_rng=random.Random(8531)
        self.add('<g id="office-stars" class="office-weather-layer" opacity="0" fill="#dbeafd">')
        for i in range(39):
            self.add(f'<circle cx="{star_rng.uniform(8,width-8):.1f}" cy="{star_rng.uniform(8,135):.1f}" r="{star_rng.uniform(.6,1.65):.1f}" opacity="{star_rng.uniform(.32,.94):.2f}"/>')
        self.add('</g><g id="office-sun" class="office-weather-layer" transform="translate(385 45)">')
        self.add('<g transform="matrix(1,-.508108,0,1,0,0)"><circle r="23" fill="#fbe5ac" opacity=".18"/><circle id="office-sun-core" r="12" fill="#ffe9ae" opacity=".89"/></g></g>')
        self.add('<g id="office-moon" class="office-weather-layer" opacity="0" transform="translate(360 38)"><g transform="matrix(1,-.508108,0,1,0,0)"><circle r="19" fill="#c6dcf6" opacity=".11"/><path d="M7 -11A13 13 0 1 0 11 9A12.5 12.5 0 0 1 7 -11Z" fill="#e0edf9" opacity=".95"/></g></g>')
        # Drift follows the full window matrix. Counter-shear only the child
        # artwork to 40% of that slope, around the shared center at x=54.
        cloud_shear=float(window_shear)*(.40-1)
        cloud_shape=f"matrix(1,{cloud_shear:.6f},0,1,0,{-54*cloud_shear:.6f})"
        self.add('<g id="office-clear-clouds" class="office-weather-layer" opacity="0">')
        self.add(f'<g transform="translate(-150 58)"><g id="office-clear-cloud-near" class="office-clear-cloud"><g class="office-clear-cloud-art" transform="{cloud_shape}">')
        self.add("""<use href="#office-clear-cloud-near-shape" class="office-clear-cloud-body" fill="url(#office-clear-cloud-near-fill)"/>
        <g clip-path="url(#office-clear-cloud-near-mask)">
          <path fill="#e7edf0" style="fill:color-mix(in srgb,#94aac2,#e7edf0 var(--office-cloud-day,100%))" opacity=".34" d="M20 24C31 21 33 14 41 15C47 15 45 10 54 9C63 6 70 12 73 18C71 17 67 17 63 20C50 17 47 26 40 24C32 23 29 26 20 24Z"/>
          <path fill="#8baabd" style="fill:color-mix(in srgb,#456582,#8baabd var(--office-cloud-day,100%))" opacity=".27" d="M8 31C15 29 19 32 25 28C33 25 38 29 42 29C52 26 53 32 62 33C71 35 79 29 85 32C96 33 103 29 113 29L112 44H8Z"/>
        </g></g></g></g>""")
        self.add(f'<g transform="translate(-150 31)"><g id="office-clear-cloud-far" class="office-clear-cloud"><g class="office-clear-cloud-art" transform="{cloud_shape}">')
        self.add("""<g opacity=".75" transform="translate(13 7)">
        <path id="office-clear-cloud-far-shape" class="office-clear-cloud-body" fill="url(#office-clear-cloud-far-fill)" d="M2 20C3 17 9 15 13 16C16 11 21 9 27 11C30 5 37 5 43 8C47 8 51 11 53 13C59 12 62 15 64 17C70 16 76 20 76 23C73 27 65 27 60 27C52 28 45 26 38 28C28 29 22 26 17 26C10 27 2 24 2 20Z"/>
        <path fill="#d6e3e8" style="fill:color-mix(in srgb,#839cb6,#d6e3e8 var(--office-cloud-day,100%))" opacity=".17" d="M17 18C26 17 29 9 39 11C44 10 48 16 45 18C35 16 31 21 26 20Z"/>
        </g></g></g></g></g>""")
        self.add('<g id="office-clouds" class="office-weather-layer" opacity="0" fill="#c3d4df">')
        for x,y,scale in ((25,31,.85),(139,51,1.26),(273,20,.97),(401,58,1.12)):
            self.add(f'<path d="M-27 12C-30 4-23-3-14-3C-13-16 8-18 14-5C30-10 43 3 36 12Z" transform="translate({x} {y}) scale({scale})" opacity=".72"/>')
        self.add('</g></g></g>')
        for i in range(26):
            x=.42+i*.50+self.rng.random()*.12
            w=.20+self.rng.random()*.28
            h=15+self.rng.random()*46
            colors=["#587b96","#6c90a5","#4e6c85","#8eb1bf"]
            fill=self.rng.choice(colors)
            self.wallright(x,w,20,h,fill,extra=f'class="office-city-building" data-city-tone="{colors.index(fill)}"')
            self.wallright(x,w,20+h-1.8,1.8,"#e9f2f7",extra='class="office-snow-cap" opacity="0"')
            for _ in range(2):
                zz=24+self.rng.random()*max(1,h-9)
                self.wallright(x+.04,min(.10,w-.04),zz,3,"#c3d4d4",extra='class="office-city-light"')
        self.add(f'<g transform="matrix(1,.508108,0,1,{gx:.2f},{gy:.2f})" aria-hidden="true" pointer-events="none"><g clip-path="url(#office-window-clip)">')
        self.add(f'<g id="office-rain" class="office-weather-layer" opacity="0"><g id="office-rain-motion"><rect x="-44" y="-57" width="{width+132:.1f}" height="293" fill="url(#office-rain-pattern)"/></g></g>')
        self.add(f'<g id="office-snow" class="office-weather-layer" opacity="0"><g id="office-snow-motion"><rect x="-104" y="-64" width="{width+156:.1f}" height="307" fill="url(#office-snow-pattern)"/></g></g></g></g>')
        for x in (.42,2.65,4.90,7.15,9.40,11.65,13.56):
            self.wallright(x,.105,12,188,"#192b40")
            self.wallright(x+.01,.026,12,188,"#516c86")
        self.wallright(.25,W-.5,83,6,"#182c41")
        self.wallright(.25,W-.5,201,5,"#182c41")
        self.wallright(.25,W-.5,12,8,"#243d54")
        # Angular patches of reflected daylight on the plank surface.
        for x in (.62,2.9,5.15,7.40,9.65,11.9):
            self.poly([(x,.25,.6),(x+1.65,.25,.6),(x+2.0,3.24,.6),(x+.25,3.24,.6)],"#b5daf4",extra='class="office-daylight" data-daylight=".10" opacity=".10"')
            self.line((x,.25,.7),(x+.25,3.24,.7),"#c5e3ee",1,extra='class="office-daylight" data-daylight=".15" opacity=".15"')
        self.wallleft(.55,.10,12,190,"#364255")
        for y in (3.2,6.4,9.7):
            self.wallleft(y,.035,10,195,"#657181")
        self.wallleft(.65,2.40,155,38,"#202a38","#707d8d")
        self.wallleft(.70,2.30,160,27,"#506077")
        self.left_text(2.85,177,"AI / STUDIO",11,"#a8d5e5",700,'data-i18n="svg.studio"')
        self.left_text(2.85,164,"COLLABORATION LAB",6.5,"#b0bccc",650,'data-i18n="svg.lab"')
        # Operational whiteboard, intentionally no fabricated live metrics.
        self.wallleft(3.35,3.90,104,80,"#181f2d","#7b8a96")
        self.wallleft(3.43,3.74,109,70,"#081824","#445d75")
        self.left_text(7.00,164,"AI ROUNDTABLE",13,"#d5e7f4",750,'data-i18n="svg.roundtable"')
        self.left_text(7.00,147,"WAITING FOR TOPIC",10,"#80c8b8",650,'id="svg-stage"')
        self.left_text(7.00,131,"3 SEATS  /  3 ROUNDS",8,"#7194ab",500,'data-i18n="svg.seatsRounds"')
        self.wallleft(3.55,3.47,116,2.8,"#4a8298")
        for y in (3.9,4.7,5.5):
            self.wallleft(y,.51,115.5,3.8,"#7dafc2")
        # Clock and framed color print.
        cx,cy=self.p(.04,7.85,172)
        self.add(f'<g id="office-clock" transform="translate({cx:.1f} {cy:.1f}) matrix(.82,-.42,0,1,0,0)"><title id="office-clock-title">Local time</title><circle r="17" fill="#afb3ac"/><circle r="14.5" fill="#e9e4d5"/><path id="office-clock-hour" d="M0 0L0 -7.5" stroke="#374053" stroke-width="2.3" stroke-linecap="round"/><path id="office-clock-minute" d="M0 0L0 -10.5" stroke="#374053" stroke-width="1.65" stroke-linecap="round"/><path id="office-clock-second" d="M0 3L0 -11.8" stroke="#ad5f54" stroke-width=".85" stroke-linecap="round"/><circle r="1.55" fill="#354052"/>')
        for j in range(12):
            a=j*math.tau/12
            self.add(f'<circle cx="{math.cos(a)*11:.1f}" cy="{math.sin(a)*11:.1f}" r=".9" fill="#65717b"/>')
        self.add('</g>')
        self.wallleft(8.3,.85,124,36,"#111b29")
        self.wallleft(8.38,.69,129,27,"#b8ad98")
        self.wallleft(8.43,.60,131,16,"#729a94")
        self.wallleft(8.48,.23,145,8,"#c47e50")
        # Door near left entrance.
        self.wallleft(9.3,1.67,3,153,"#172637","#5c6775")
        self.wallleft(9.40,1.46,7,143,"#455364","#1d2938")
        self.wallleft(9.48,1.29,89,50,"#264457","#798c9a")
        self.wallleft(9.48,1.29,13,58,"#3b4a5a")
        self.wallleft(9.51,.14,77,7,"#c1b79b")
        self.left_text(10.8,161,"ENTRANCE",7,"#a7bbc5",650,'data-i18n="svg.entrance"')
    def pot(self,x,y,scale=1,z=0,kind=0):
        self.ellipse(x+.10,y+.08,.26*scale,.22*scale,z,"#1b2026",extra='opacity=".30"')
        r=.24*scale
        self.box(x-r,y-r,2*r,2*r,z,15*scale,"#c7b9a2","#7d8275","#646f67")
        self.circle(x,y,r*.86,z+15*scale,"#37493a")
        X,Y=self.p(x,y,z+15*scale)
        self.add(f'<g transform="translate({X:.1f} {Y:.1f}) scale({scale:.2f})">')
        if kind:
            self.add('<path d="M0 0V-47M0-10L-17-31M0-22L17-40" stroke="#547459" stroke-width="2" fill="none"/><path d="M-17-32l-16-8 11 17 12 3M17-41l13-10-1 20-15 3M0-45l-7-18 16 10-9 15M-2-19l-23-14 10 25 15-3M5-20l22-10-9 20-13 2" fill="#5a9473"/><path d="M-1-34l-17-18 2 19 14 8M9-33l24-16-6 19-16 7" fill="#8fb976"/>')
        else:
            self.add('<path d="M0 0l-4-18 -15-21 10 34z" fill="#426e51"/><path d="M0 0L9-35 23-45 13-13Z" fill="#7ca16c"/><path d="M0-1L-7-37 0-51 7-25Z" fill="#4e885e"/><path d="M0-1L17-22 31-24 20-8Z" fill="#83b179"/><path d="M0-1L-18-23 -31-25 -18-6Z" fill="#5b9c68"/>')
        self.add('</g>')
    def bookcase(self):
        x,y=.28,.24; w,d=.84,2.55
        self.shadow(x,y,w,d)
        self.box(x,y,w,d,0,7,"#8a674a","#72523a","#624631")
        self.box(x,y,.13,d,7,123,"#bb8756","#6e4a36","#563b32")
        self.box(x,y,w,.11,7,123,"#bf9161","#775238","#634631")
        self.box(x,y+d-.11,w,.11,7,123,"#bf9161","#775238","#634631")
        for z in (7,46,85,125):
            self.box(x,y,w,d,z,5,"#bb8655","#8c603d","#624b36")
        for z in (12,51,90):
            yy=y+.16
            while yy<y+d-.20:
                dw=.10+self.rng.random()*.13;hh=17+self.rng.random()*14
                color=self.rng.choice(["#b2654c","#d5ac68","#497d8c","#788b62","#d4c4a7","#9c735b","#7e6580"])
                self.box(x+.27,yy,.42,dw,z,hh,color,color,"#544d47")
                yy+=dw+.037
        self.pot(x+.5,y+.35,.36,z=130)
    def cabinet(self):
        x,y=.35,7.3
        self.shadow(x,y,.95,1.7)
        self.box(x,y,.95,1.7,0,43,"#b9946c","#5c5853","#44494f")
        for off in (6,20,34):
            self.poly([(x+.96,y+.10,off),(x+.96,y+1.6,off),(x+.96,y+1.6,off+1.7),(x+.96,y+.10,off+1.7)],"#af9271")
        self.box(x+.1,y+.26,.68,.85,43,16,"#d4d7d6","#8c969f","#626f7c")
        self.box(x+.19,y+.32,.48,.66,59,4,"#566879","#7c858a","#5b6772")
        self.pot(x+.48,y+1.47,.42,z=44)
    def coffee_corner(self):
        x,y=.28,4.00
        self.shadow(x,y,.90,1.92,.38)
        self.box(x,y,.9,1.92,0,39,"#66727a","#43515a","#34414a")
        self.box(x-.06,y-.04,1.02,2.00,39,5,"#d8b489","#a48258","#775e45")
        for yy in (y+.13,y+.75,y+1.37):
            self.poly([(x+.905,yy,5),(x+.905,yy+.43,5),(x+.905,yy+.43,34),(x+.905,yy,34)],"#697b81","#46565d")
            self.line((x+.912,yy+.08,28),(x+.912,yy+.35,28),"#a6a9a1",1.6)
        self.box(x+.12,y+.27,.63,.63,44,25,"#606d79","#263743","#21303a")
        self.box(x+.21,y+.34,.42,.40,69,4,"#a1aab0","#4b5c67","#3a4b55")
        self.poly([(x+.755,y+.34,49),(x+.755,y+.75,49),(x+.755,y+.75,64),(x+.755,y+.34,64)],"#c5b7a0","#53606a")
        self.poly([(x+.76,y+.41,52),(x+.76,y+.68,52),(x+.76,y+.68,59),(x+.76,y+.41,59)],"#283a43")
        self.box(x+.81,y+.48,.14,.14,44,8,"#e8e1cc","#a3aaa0","#71807b")
        self.box(x+.24,y+1.07,.48,.61,44,2,"#f1d4a2","#9c8a77","#736b62")
        for yy in (y+1.16,y+1.47):
            self.box(x+.37,yy,.15,.16,46,8,"#e4e4d7","#bdc4b7","#999e95")
            self.slab(x+.39,yy+.02,.11,.12,54.4,"#664b38")
        self.wallleft(4.13,1.37,69,2,"#a3a199")
    def floor_lamp(self,x,y):
        self.ellipse(x+.05,y+.08,.31,.31,1,"#151d27",extra='opacity=".42"')
        self.box(x-.23,y-.23,.46,.46,0,5,"#c0a582","#72674e","#625941")
        self.box(x-.045,y-.045,.09,.09,5,64,"#d2b488","#7f7765","#616052")
        self.box(x-.28,y-.28,.56,.56,65,17,"#e3c79a","#bb9e72","#8d7a62")
        X,Y=self.p(x,y,64)
        self.add(f'<ellipse cx="{X:.1f}" cy="{Y+14:.1f}" rx="53" ry="60" fill="url(#warmLamp)" opacity=".78"/>')
    def screen(self,x,y,w,z,h=33,bright=True):
        self.box(x+w*.42,y+.15,w*.18,.23,z,6,"#424e5a","#253441","#172530")
        self.box(x+w*.15,y+.04,w*.72,.39,z-.3,2,"#384453","#202e3c","#1b2836")
        self.box(x,y,w,.095,z+6,h,"#536779","#25394d","#16283b")
        # Front (y+) panel projected with x and height.
        Y=y+.106
        self.poly([(x+.044,Y,z+8),(x+w-.044,Y,z+8),(x+w-.044,Y,z+h+4),(x+.044,Y,z+h+4)],"url(#monitorGlass)","#5c859e")
        X,YY=self.p(x+.09,Y,z+h+1)
        self.add(f'<g transform="matrix(1,.508,0,1,{X:.1f},{YY:.1f})" opacity=".9">')
        avail=w*SX-8
        self.add(f'<rect width="{avail:.1f}" height="3" fill="#3c7896"/><rect y="5" width="{avail*.23:.1f}" height="{h-11:.1f}" fill="#143146"/>')
        for i in range(5):
            ln=max(2,(avail-13)*self.rng.uniform(.35,.87))
            color=["#73bbed","#84d2b8","#e6b875","#86a1cc","#4e94b1"][i]
            self.add(f'<rect x="{avail*.28:.1f}" y="{7+i*4.0:.1f}" width="{ln*.65:.1f}" height="1.65" rx=".6" fill="{color}"/>')
        self.add('</g>')
        self.poly([(x+.08,Y,z+6.4),(x+w-.06,Y,z+6.4),(x+w-.06,Y,z+7.8),(x+.08,Y,z+7.8)],"#244858")
    def station(self,x,y,agent,key,label,color,index):
        # desk rug, steel legs, wood top and surface equipment
        self.slab(x-.19,y-.15,2.94,2.85,.6,["#735364","#526f72","#595d83"][index],"#c0aabe")
        for j in range(3):
            self.line((x-.12,y+2.5+j*.055,.7),(x+2.67,y+2.5+j*.055,.7),"#d1c0b9",.6,extra='opacity=".35"')
        self.shadow(x,y,2.73,1.32,.42)
        for xx in (x+.09,x+2.49):
            for yy in (y+.10,y+1.11):
                self.box(xx,yy,.11,.13,0,43,"#586575","#242f40","#1b2835")
        self.box(x+.09,y+.12,.48,1.06,0,39,"#7b6758","#39464c","#283638")
        for z in (10,23,35):
            self.line((x+.19,y+1.19,z),(x+.49,y+1.19,z),"#7b8990",1)
        self.box(x,y,2.71,1.30,41,6,"#e2bc88","#98613b","#704e36","#65482f")
        self.box(x+.06,y+.04,2.59,1.17,47,.8,"#c6a374","#977652","#8b6446")
        self.screen(x+.20,y+.19,1.08,47,h=35)
        self.screen(x+1.34,y+.19,1.08,47,h=32)
        GX,GY=self.p(x+1.25,y+.32,64)
        self.add(f'<ellipse cx="{GX:.1f}" cy="{GY:.1f}" rx="49" ry="43" fill="url(#blueGlow)" opacity=".44"/>')
        # laptop keyboard and mouse
        self.box(x+.75,y+.91,.91,.22,48,1.6,"#273d4b","#142534","#192b34")
        for row in range(3):
            for col in range(10):
                self.slab(x+.80+col*.077,y+.935+row*.051,.049,.028,50,"#769cae")
        self.box(x+1.82,y+.87,.18,.23,48,1.8,"#d7e0d7","#81959d","#566e7b")
        # stationary notebook, small cup and lamp
        self.box(x+.15,y+.91,.42,.27,48,2.3,"#9bb4c6","#b1a696","#637785")
        self.line((x+.17,y+.96,50.6),(x+.52,y+.96,50.6),"#d7ddd0",.8)
        self.box(x+2.32,y+.90,.17,.18,48,8,"#e7d2ab","#c09b72","#927455")
        self.slab(x+2.35,y+.925,.11,.13,56.5,"#5e4836")
        self.box(x+2.48,y+.12,.12,.12,47,26,"#8e9b9e","#566879","#374653")
        self.box(x+2.31,y+.10,.35,.18,71,7,"#c5bd9e","#918265","#5a574c")
        LX,LY=self.p(x+2.48,y+.18,65);self.add(f'<ellipse cx="{LX:.1f}" cy="{LY+15:.1f}" rx="62" ry="54" fill="url(#warmLamp)"/>')
        # Chair base: castors, pedestal, back and cushioned seat.
        cx,cy=x+1.37,y+2.02
        self.ellipse(cx,cy,.58,.48,1,"#1c2331",extra='opacity=".62"')
        for dx,dy in ((.40,.08),(-.40,-.08),(.08,.40),(-.08,-.40)):
            self.line((cx,cy,8),(cx+dx,cy+dy,5),"#212d3c",4)
            self.box(cx+dx-.07,cy+dy-.06,.14,.12,0,5,"#4e5969","#232e3a","#111b27")
        self.box(cx-.08,cy-.08,.16,.16,6,17,"#718391","#3a4b58","#273844")
        self.box(cx-.44,cy+.30,.88,.15,22,36,"#3e4d60","#293747","#202c3b")
        self.box(cx-.44,cy-.36,.88,.72,21,7,"#566571","#344450","#283a49")
        self.box(cx-.46,cy-.30,.10,.62,28,12,"#667482","#273542","#172534")
        self.box(cx+.36,cy-.30,.10,.62,28,12,"#667482","#273542","#172534")
    def character(self,agent,key,label,color,index):
        # Separate sprites from the approved room art: only these groups move.
        route=AGENT_ROUTES[agent]
        X,Y=self.p(*route[0])
        route_text=";".join(f"{x},{y}" for x,y in route)
        lounge_text=";".join(f"{x},{y}" for x,y in LOUNGE_ROUTES[agent])
        size=70 if key=="dot" else 76
        head_y=-size-9
        self.add(f'<g id="avatar-{agent}" class="agent-avatar" data-route="{route_text}" data-lounge-route="{lounge_text}" data-location="desk" data-motion="idle" data-behavior="idle" data-facing="front" style="--avatar-delay:{-index*.73:.2f}s;--speech-delay:{-index*2.1:.2f}s;--blink-delay:{-index*1.19:.2f}s" transform="translate({X:.1f} {Y:.1f})" data-state="waiting">')
        self.add('<ellipse class="avatar-ground-shadow" cx="0" cy="1" rx="21" ry="7" fill="#0a1220" opacity=".40"/>')
        self.add('<g class="avatar-seat-shift"><g class="avatar-scale"><g class="avatar-lean"><g class="avatar-body-bob">')
        self.add(f'<g class="avatar-trigger" role="button" tabindex="0" aria-label="{label}" aria-describedby="state-{agent}" aria-expanded="false">')
        head_circle=f'cx="0" cy="{head_y+size/2:g}" r="{size/2:g}"'
        self.add(f'<circle class="avatar-hit" {head_circle}/><circle class="avatar-ring" {head_circle}/>')
        self.add(animated_avatar(key,-size/2,head_y,size,agent))
        self.add('</g>')
        self.add('</g></g></g></g>')
        # Symbolic speech icon (no fabricated chat text); phase-driven, not telemetry.
        self.add(f'<g class="avatar-speech"><path d="M4-101h25a5 5 0 015 5v8a5 5 0 01-5 5H15l-7 5 2-5H4a5 5 0 01-5-5v-8a5 5 0 015-5Z" fill="{color}" stroke="#26374c" stroke-width=".9"/><circle cx="8" cy="-92" r="1.8" fill="#152438"/><circle cx="16" cy="-92" r="1.8" fill="#152438"/><circle cx="24" cy="-92" r="1.8" fill="#152438"/></g>')
        self.add('</g>')
    def lowtable(self,cx,cy,rx,ry,z=32):
        self.ellipse(cx+.1,cy+.12,rx,ry,1,"#10151b",extra='opacity=".38" filter="url(#softShadow)"')
        for dx,dy in ((-.65,.0),(.65,.0),(.0,-.4),(.0,.4)):
            self.box(cx+dx*rx-.07,cy+dy*ry-.07,.14,.14,0,z,"#887b64","#514333","#352f2d")
        self.ellipse(cx,cy,rx,ry,z,"#825c41","#674733")
        self.ellipse(cx,cy,rx,ry,z+4,"#e2b47c","#805a38")
        self.ellipse(cx,cy,rx*.91,ry*.91,z+4.2,"#cda06a","#b58a55")
    def empty_chair(self,cx,cy,back="south",color="#527a78"):
        self.ellipse(cx+.03,cy+.03,.42,.44,1,"#1d2027",extra='opacity=".38"')
        for dx in (-.28,.28):
            for dy in (-.28,.28):
                self.box(cx+dx,cy+dy,.08,.08,0,23,"#a39a8c","#5b5653","#4a4441")
        if back=="south":self.box(cx-.36,cy+.29,.72,.12,23,25,color,"#34585c","#294747")
        else:self.box(cx+.29,cy-.36,.12,.72,23,25,color,"#34585c","#294747")
        self.box(cx-.35,cy-.35,.70,.70,22,6,"#7fa19a","#4b686c","#37585d")
    def meeting(self):
        # A compact second collaboration zone; no fictional people.
        self.slab(2.71,5.35,3.82,3.30,.4,"#4e6b6a","#b9bd99")
        for i in range(5):
            self.line((2.79,5.43+i*.71,.6),(6.47,5.43+i*.71,.6),"#81a399",.55,extra='opacity=".5"')
        cx,cy=4.61,6.89
        self.empty_chair(cx-.12,cy-1.18,"south")
        self.empty_chair(cx-1.40,cy+.08,"east")
        self.lowtable(cx,cy,1.08,.74,39)
        self.box(cx-.37,cy-.25,.43,.23,43,2,"#dde1cf","#a4a59d","#7d8d89")
        for i in range(3):self.line((cx-.34,cy-.22+i*.055,45.5),(cx-.02,cy-.22+i*.055,45.5),"#78969c",.65)
        self.box(cx+.30,cy+.10,.32,.27,43,2,"#4e7489","#2f4a5f","#264050")
        self.box(cx-.06,cy+.24,.11,.11,43,7,"#d7ad72","#a77e52","#825d42")
        self.empty_chair(cx+.08,cy+1.19,"south")
        self.empty_chair(cx+1.39,cy-.05,"east")
    def sofa_module(self,x,y,w,d,back="north"):
        self.shadow(x,y,w,d)
        self.box(x,y,w,d,0,10,"#536c65","#263e40","#203334")
        self.box(x,y,w,d,10,12,"#729786","#39685c","#2e534e")
        if back=="north":
            self.box(x,y,w,.22,22,25,"#77a08e","#466f63","#35564e")
            self.box(x,y+.22,.20,d-.22,22,16,"#8caa9c","#527b6c","#3b6156")
            self.box(x+w-.20,y+.22,.20,d-.22,22,16,"#8caa9c","#527b6c","#3b6156")
            n=max(1,round(w/.70))
            for i in range(n):
                xx=x+.22+i*(w-.44)/n
                self.box(xx,y+.28,(w-.44)/n-.035,d-.37,22,5,"#94b1a0","#557d71","#486d61")
        else:
            self.box(x,y,.22,d,22,25,"#77a08e","#466f63","#35564e")
            n=max(1,round(d/.70))
            for i in range(n):
                yy=y+.17+i*(d-.34)/n
                self.box(x+.27,yy,w-.34,(d-.34)/n-.035,22,5,"#94b1a0","#557d71","#486d61")
    def lounge(self):
        self.slab(8.26,6.70,4.55,3.77,.45,"#456e63","#91a991")
        self.slab(8.40,6.84,4.27,3.48,.55,"#5b8576")
        for j in range(5):
            self.line((8.46,6.92+j*.65,.7),(12.63,6.92+j*.65,.7),"#6e9686",.6,extra='opacity=".65"')
        self.sofa_module(8.24,6.45,3.92,1.18)
        self.sofa_module(8.24,7.63,1.15,2.43,"west")
        # Throw cushions on armrests and coffee table.
        self.box(9.82,6.79,.47,.38,27,11,"#d8b16e","#907846","#856742")
        self.box(10.43,6.78,.45,.40,27,10,"#c38268","#926153","#6f5149")
        self.box(8.61,8.78,.40,.47,27,9,"#b0c2a0","#6a927e","#4f7767")
        self.lowtable(10.56,8.93,.86,.61,22)
        self.box(10.21,8.75,.47,.28,26,2.0,"#f0d4a1","#aa8a6b","#8c7354")
        self.box(10.67,8.99,.12,.12,26,8,"#ddd5bd","#aa9f82","#796f5c")
        self.circle(10.73,9.05,.045,34.3,"#745340")
    def console(self):
        x,y=11.74,.72
        self.shadow(x,y,1.35,1.1)
        self.box(x,y,1.30,1.08,0,80,"#465569","#263745","#172736")
        for z in range(9,73,11):
            self.poly([(x+.1,y+1.087,z),(x+1.19,y+1.087,z),(x+1.19,y+1.087,z+7),(x+.1,y+1.087,z+7)],"#121d2c","#4c5968")
            for xx in (.27,.39):
                X,Y=self.p(x+xx,y+1.095,z+3)
                self.add(f'<circle cx="{X:.1f}" cy="{Y:.1f}" r="1.6" fill="#718a9c"/>')
        self.box(x+.15,y+.14,1.0,.80,80,4,"#8196a5","#43566a","#34475a")
        self.pot(x+.65,y+.43,.45,z=84)
    def finish(self):
        self.add('</svg>')
    def render(self):
        self.start();self.architecture()
        # Depth ordering: back fixtures, stations, left dining/conference, then front lounge.
        self.bookcase()
        self.console()
        self.station(2.1,1.37,*AGENTS[0],0)
        self.station(5.54,1.37,*AGENTS[1],1)
        self.station(8.98,1.37,*AGENTS[2],2)
        self.coffee_corner()
        self.cabinet()
        self.pot(1.53,4.96,.64,kind=1)
        self.meeting()
        self.pot(13.18,4.55,.94,kind=1)
        self.pot(1.45,9.52,.85,kind=0)
        self.lounge()
        self.floor_lamp(8.04,9.99)
        self.pot(12.93,10.58,.79,kind=1)
        self.pot(7.5,10.62,.58,kind=0)
        self.add('<g id="agent-characters">')
        for i,agent in enumerate(AGENTS):
            self.character(*agent,i)
        self.add("</g>")
        self.finish()
        return "".join(self.parts)


def render_office():
    return Office().render()
