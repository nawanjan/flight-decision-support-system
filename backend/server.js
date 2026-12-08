require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const DUFFEL_API_URL = 'https://api.duffel.com/air/offer_requests?return_offers=true';
const USD_TO_LKR_RATE = 300; // දළ වශයෙන් ඩොලරයක අගය (පසුව live API එකකින් ගන්න පුළුවන්)

// ISO 8601 duration (උදා: PT5H30M) මිනිත්තු වලට හරවන function එක
function parseDurationToMinutes(isoDuration) {
  if (!isoDuration) return 0;
  const hoursMatch = isoDuration.match(/(\d+)H/);
  const minutesMatch = isoDuration.match(/(\d+)M/);
  const hours = hoursMatch ? parseInt(hoursMatch[1], 10) : 0;
  const minutes = minutesMatch ? parseInt(minutesMatch[1], 10) : 0;
  return hours * 60 + minutes;
}

// Layover (Transit) කාලය ගණනය කරන function එක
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

// Flights Search කරන API Endpoint එක
app.post('/api/flights/search', async (req, res) => {
  try {
    const { origin = 'CMB', destination, departureDate, adults = 1, cabinClass = 'economy' } = req.body;

    if (!destination || !departureDate) {
      return res.status(400).json({ error: 'Destination සහ Departure Date අනිවාර්යයි.' });
    }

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

    // Decision Support System එකට අවශ්‍ය විදිහට data ටික පිරිසිදු කරගැනීම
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

    res.json({
      count: formattedFlights.length,
      flights: formattedFlights,
    });
  } catch (error) {
    console.error('Duffel API Error:', error.response?.data || error.message);
    res.status(500).json({ error: 'Flight data ලබාගැනීමේදී දෝෂයක් ඇතිවිය.' });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});