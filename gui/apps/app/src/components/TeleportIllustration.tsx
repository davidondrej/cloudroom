import cloudUrl from "../../../../assets/room-cloud.png";

export function TeleportIllustration() {
  return (
    <svg
      aria-hidden="true"
      className="art"
      viewBox="0 0 700 245"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <defs>
        <pattern
          id="first-run-dots"
          width="5"
          height="5"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(20)"
        >
          <circle
            r="1.05"
            cx="2.5"
            cy="2.5"
            fill="currentColor"
            stroke="none"
          />
        </pattern>
        <pattern
          id="first-run-keys"
          width="13"
          height="6"
          patternUnits="userSpaceOnUse"
          patternTransform="skewX(-33)"
        >
          <path d="M1 2H10" stroke="#29251e" strokeWidth="3.5" />
        </pattern>
        <path
          id="first-run-glint"
          d="M0-14Q1-1 10 0Q1 1 0 14Q-1 1-10 0Q-1-1 0-14Z"
        />
      </defs>
      <g className="glow" fill="#bfff00" stroke="none">
        <circle cx="559" cy="120" r="92" />
        <circle
          cx="559"
          cy="120"
          r="102"
          fill="url(#first-run-dots)"
          opacity=".56"
        />
      </g>
      <g strokeWidth="1.8">
        <use
          href="#first-run-glint"
          transform="translate(67 83) rotate(-10)"
          fill="#bfff00"
        />
        <use
          href="#first-run-glint"
          transform="translate(629 32) scale(.83)"
          fill="#bfff00"
        />
        <use
          href="#first-run-glint"
          transform="translate(651 67) scale(.42)"
          fill="currentColor"
        />
        <use
          href="#first-run-glint"
          transform="translate(412 169) scale(.76)"
          fill="currentColor"
        />
        <use
          href="#first-run-glint"
          transform="translate(321 192) scale(.48)"
          fill="#bfff00"
        />
      </g>
      <path
        d="M28 208Q123 204 269 207M65 217h51m106 0h53m-131 8h60"
        strokeWidth="1.7"
      />
      <path d="M35 189h34l-4 18H40Z" fill="#bfff00" stroke="#29251e" />
      <path
        d="M48 188Q19 180 27 162Q42 162 49 184Q33 150 48 146Q61 150 54 181Q60 155 75 160Q80 173 55 189Z"
        className="sky"
      />
      <path d="M34 171l13 15m1-29 4 27m15-15-11 16" strokeWidth="1.6" />
      <g stroke="#201e18" strokeWidth="3">
        <g>
          <path
            d="M103 183L82 91Q81 82 90 81L221 76Q231 76 233 84L253 176Z"
            stroke="currentColor"
            fill="currentColor"
          />
          <path
            d="M108 183L87 91Q86 83 94 83L222 78Q228 78 230 86L251 178Z"
            fill="#fffbed"
          />
          <path d="M115 173L97 94L221 89L239 169Z" fill="#23241e" />
          <path
            d="M125 118l12 8-8 9m16 0h16"
            stroke="#bfff00"
            strokeWidth="4"
          />
          <path
            d="M132 148l63-2m-60 12 43-1"
            stroke="#fffbed"
            strokeWidth="2.5"
          />
          <path
            d="M196 105l15-1m-22 8 24-1"
            stroke="#fffbed"
            strokeWidth="1.5"
            opacity=".45"
          />
        </g>
        <path
          d="M104 181l145-5 37 20-4 8-145 4q-6 0-11-4l-22-15Z"
          fill="#25231c"
        />
        <path d="M104 181l145-5 37 20-151 5Z" fill="#fffbed" />
        <path
          d="M124 183l116-4 22 11-117 4Z"
          stroke="none"
          fill="url(#first-run-keys)"
        />
        <path d="M184 196l39-1" strokeWidth="1.6" />
      </g>
      <path
        d="M244 110C274 35 367 35 383 89C399 144 331 147 340 99S425 40 490 92"
        strokeDasharray="4 7"
        strokeWidth="2.2"
      />
      <g stroke="#211e19" strokeWidth="2.6">
        <path d="M263 56l68-29-21 52-16-17-11 9-1-17Z" fill="#bfff00" />
        <path d="M283 71l7-14 41-30-49 27m8 3 5 6" />
        <path d="M283 71l7-14 5 6Z" fill="#29251e" />
      </g>
      <g>
        <image
          href={cloudUrl}
          x="456"
          y="20"
          width="210"
          height="210"
          transform="rotate(7 561 125)"
        />
        <path
          d="M666 114l13-6m-12 19 17 1m-22 12 11 6M463 72l-9-14m-4 23-14-6"
          strokeWidth="3"
        />
      </g>
      <path d="M481 213q29 2 44 0m-26 6h55m55-12 35-3" strokeWidth="1.6" />
    </svg>
  );
}
