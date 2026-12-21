// @ts-check
// Synthetic vehicles and a synthetic dealership for training conversations. Nothing here is
// real inventory; the AI is told to use only these facts.

export const TEST_DEALERSHIP = {
  name: 'Northgate Auto (synthetic test dealership)',
  address: '1200 Example Avenue, Springfield',
  hours: 'Monday to Friday 9am to 7pm, Saturday 9am to 5pm, closed Sunday',
};

export const TEST_VEHICLES = [
  {
    id: 'tundra-2021',
    title: '2021 Toyota Tundra SR5 CrewMax 4x4',
    price: 41990,
    mileage: 38412,
    facts: [
      'Stock number: NG-1042',
      'Listed price: $41,990',
      'Mileage: 38,412',
      'Exterior: Magnetic Gray; interior: black cloth',
      'Engine: 5.7L V8, automatic, four-wheel drive',
      'Features: TRD Off-Road package, tow package, backup camera, Apple CarPlay, bed liner',
      'Condition notes: one previous owner, clean history report on file, new front tires',
      'Availability: listed as available',
    ],
  },
  {
    id: 'civic-2019',
    title: '2019 Honda Civic EX Sedan',
    price: 18750,
    mileage: 52980,
    facts: [
      'Stock number: NG-0877',
      'Listed price: $18,750',
      'Mileage: 52,980',
      'Exterior: Lunar Silver; interior: black cloth',
      'Engine: 1.5L turbo four-cylinder, CVT automatic, front-wheel drive',
      'Features: sunroof, heated seats, Honda Sensing safety suite, Apple CarPlay and Android Auto',
      'Condition notes: two previous owners, small scratch on rear bumper',
      'Availability: listed as available',
    ],
  },
  {
    id: 'f150-2020',
    title: '2020 Ford F-150 XLT SuperCrew 4x4',
    price: 36400,
    mileage: 61205,
    facts: [
      'Stock number: NG-0951',
      'Listed price: $36,400',
      'Mileage: 61,205',
      'Exterior: Oxford White; interior: gray cloth',
      'Engine: 2.7L EcoBoost V6, 10-speed automatic, four-wheel drive',
      'Features: 302A package, trailer brake controller, remote start, 360-degree camera',
      'Condition notes: fleet vehicle history, recent oil service',
      'Availability: listed as available',
    ],
  },
  {
    id: 'equinox-2018',
    title: '2018 Chevrolet Equinox LT AWD',
    price: 15900,
    mileage: 74330,
    facts: [
      'Stock number: NG-0733',
      'Listed price: $15,900',
      'Mileage: 74,330',
      'Exterior: Cajun Red; interior: jet black cloth',
      'Engine: 1.5L turbo four-cylinder, 6-speed automatic, all-wheel drive',
      'Features: heated front seats, power liftgate, remote start, 7-inch touchscreen',
      'Condition notes: one previous owner, minor wear on driver seat',
      'Availability: listed as available',
    ],
  },
];

/** @param {string} id */
export function getVehicle(id) {
  return TEST_VEHICLES.find((v) => v.id === id) ?? TEST_VEHICLES[0];
}

/** @param {string} id */
export function vehicleSheet(id) {
  const v = getVehicle(id);
  return [
    `Vehicle: ${v.title}`,
    ...v.facts.map((f) => `- ${f}`),
    `Dealership: ${TEST_DEALERSHIP.name}`,
    `- Address: ${TEST_DEALERSHIP.address}`,
    `- Hours: ${TEST_DEALERSHIP.hours}`,
  ].join('\n');
}
