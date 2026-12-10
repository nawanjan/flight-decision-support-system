require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const DUFFEL_API_URL = 'https://api.duffel.com/air/offer_requests?return_offers=true';
const USD_TO_LKR_RATE = 300;

function parseDurationToMinutes(isoDuration) {
  if (!isoDuration) return 0;
  const hoursMatch = isoDuration.match(/(\d+)H/);
  const minutesMatch = isoDuration.match(/(\d+)M/);
  const hours = hoursMatch ? parseInt(hoursMatch[1], 10) : 0;
  const minutes = minutesMatch ? parseInt(minutesMatch[1], 10) : 0;
  return hours * 60 + minutes;
}

function calculateLayoverMinutes(segments) {
  if (!segments || segments.length <= 1) return 0;
  let totalLayover = 0;
  for (let i = 0; i < segments.length - 1; i++) {
    const arrivalTime = new Date(segments[i].arriving_at);
    const nextDepartureTime = new Date(segments[i + 1].departing_at);
    const diffMinutes = Math.round((nextDepartureTime - arrivalTime) / (1000 * 60));
    totalLayover += diffMinutes;
  }
  return totalLayover;
}

// Layover පහසුව (Transit Convenience) මනින function එක (0 - 1 අතර අගයක්)
function calculateTransitComfortScore(stops, layoverMinutes) {
  if (stops === 0) return 1.0; // Direct flight = උපරිම පහසුව
  if (layoverMinutes < 60) return 0.3; // පැය 1ට අඩු නම් flight miss වීමේ අවදානම වැඩියි
  if (layoverMinutes >= 90 && layoverMinutes <= 240) return 0.9; // පැය 1.5 - 4 අතර ප්‍රශස්ත layover කාලය
  if (layoverMinutes > 240 && layoverMinutes <= 480) return 0.6;
  return 0.25; // පැය 8ට වැඩි නම් අපහසුයි
}

// MCDM (Multi-Criteria Decision-Making) Weighted Scoring Engine
function rankFlightsWithMCDM(flights, weights = { price: 0.45, duration: 0.30, comfort: 0.25 }) {
  if (flights.length === 0) return [];

  const prices = flights.map((f) => f.priceUSD);
  const durations = flights.map((f) => f.totalDurationMinutes);

  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  const minDuration = Math.min(...durations);
  const maxDuration = Math.max(...durations);

  // Cheapest & Fastest හඳුනාගැනීම
  const cheapestOfferId = flights.reduce((a, b) => (a.priceUSD < b.priceUSD ? a : b)).offerId;
  const fastestOfferId = flights.reduce((a, b) =>
    a.totalDurationMinutes < b.totalDurationMinutes ? a : b
  ).offerId;

  const scoredFlights = flights.map((flight) => {
    // Min-Max Normalization (0 සිට 1 දක්වා)
    const priceScore =
      maxPrice === minPrice ? 1 : (maxPrice - flight.priceUSD) / (maxPrice - minPrice);

    const durationScore =
      maxDuration === minDuration
        ? 1
        : (maxDuration - flight.totalDurationMinutes) / (maxDuration - minDuration);

    const comfortScore = calculateTransitComfortScore(flight.stops, flight.layoverMinutes);

    // Weighted Sum Model (ලකුණු 100න්)
    const rawScore =
      priceScore * weights.price +
      durationScore * weights.duration +
      comfortScore * weights.comfort;

    const decisionScore = Math.round(rawScore * 100);

    // Recommendation Reasons (Decision Explanation)
    const reasons = [];
    if (flight.stops === 0) reasons.push('Direct Flight (No Transit)');
    else if (flight.layoverMinutes >= 90 && flight.layoverMinutes <= 240)
      reasons.push('Optimal Layover Window');
    if (flight.offerId === cheapestOfferId) reasons.push('Lowest Fare');
    if (flight.offerId === fastestOfferId) reasons.push('Shortest Travel Time');

    return {
      ...flight,
      decisionScore,
      breakdown: {
        priceScore: Math.round(priceScore * 100),
        durationScore: Math.round(durationScore * 100),
        comfortScore: Math.round(comfortScore * 100),
      },
      badges: reasons,
    };
  });

  // වැඩිම Decision Score එක අනුව පෙළගැස්වීම
  scoredFlights.sort((a, b) => b.decisionScore - a.decisionScore);

  if (scoredFlights.length > 0) {
    scoredFlights[0].badges.unshift('AI Best Overall');
  }

  return scoredFlights;
}

app.post('/api/flights/search', async (req, res) => {
  try {
    const {
      origin = 'CMB',
      destination,
      departureDate,
      adults = 1,
      cabinClass = 'economy',
      priority = 'balanced', // 'balanced' | 'cheapest' | 'fastest' | 'comfort'
    } = req.body;

    if (!destination || !departureDate) {
      return res.status(400).json({ error: 'Destination සහ Departure Date අනිවාර්යයි.' });
    }

    // Traveler ගේ අවශ්‍යතාවය අනුව MCDM Weights වෙනස් කිරීම
    const weightProfiles = {
      balanced: { price: 0.45, duration: 0.30, comfort: 0.25 },
      cheapest: { price: 0.70, duration: 0.15, comfort: 0.15 },
      fastest: { price: 0.20, duration: 0.60, comfort: 0.20 },
      comfort: { price: 0.20, duration: 0.25, comfort: 0.55 },
    };
    const selectedWeights = weightProfiles[priority] || weightProfiles.balanced;

    const passengers = Array.from({ length: adults }, () => ({ type: 'adult' }));

    const response = await axios.post(
      DUFFEL_API_URL,
      {
        data: {
          slices: [
            {
              origin: origin.toUpperCase(),
              destination: destination.toUpperCase(),
              departure_date: departureDate,
            },
          ],
          passengers,
          cabin_class: cabinClass,
        },
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.DUFFEL_ACCESS_TOKEN}`,
          'Duffel-Version': 'v2',
          'Content-Type': 'application/json',
        },
      }
    );

    const rawOffers = response.data.data.offers || [];

    const formattedFlights = rawOffers.slice(0, 20).map((offer) => {
      const slice = offer.slices[0];
      const segments = slice.segments;
      const priceUSD = parseFloat(offer.total_amount);

      return {
        offerId: offer.id,
        airline: offer.owner.name,
        airlineLogo: offer.owner.logo_symbol_url,
        origin: slice.origin.iata_code,
        destination: slice.destination.iata_code,
        departureTime: segments[0].departing_at,
        arrivalTime: segments[segments.length - 1].arriving_at,
        stops: segments.length - 1,
        totalDurationMinutes: parseDurationToMinutes(slice.duration),
        layoverMinutes: calculateLayoverMinutes(segments),
        priceUSD: priceUSD,
        priceLKR: Math.round(priceUSD * USD_TO_LKR_RATE),
        currency: offer.total_currency,
      };
    });

    const rankedFlights = rankFlightsWithMCDM(formattedFlights, selectedWeights);

    res.json({
      count: rankedFlights.length,
      priorityUsed: priority,
      weights: selectedWeights,
      flights: rankedFlights,
    });
  } catch (error) {
    console.error('Duffel API Error:', error.response?.data || error.message);
    res.status(500).json({ error: 'Flight data ලබාගැනීමේදී දෝෂයක් ඇතිවිය.' });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Flight DSS Server running on http://localhost:${PORT}`);
});