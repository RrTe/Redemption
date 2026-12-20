const { Card } = require("../state/Card");

class CardFactory {
  /**
   * Creates a new Card instance from database data.
   * @param {object} cardData Data from cardDatabase.
   * @param {string} ownerId Session ID of the original owner.
   * @param {string} instanceId Unique string for the card ID.
   * @param {string} zone Target zone.
   * @param {string} controllerId Optional controller ID (defaults to owner).
   * @returns {Card} The initialized Card instance.
   */
  static createCard(cardData, ownerId, instanceId, zone, controllerId = null) {
    const card = new Card();
    card.id = instanceId;
    card.templateId = String(cardData.id || cardData.Id || "");
    card.originalOwnerId = ownerId;
    card.controllerId = controllerId || ownerId;
    card.zone = zone;
    card.IsStarCard = !!cardData.IsStarCard;

    // Map properties from DB, but protect the unique instance ID
    Object.entries(cardData).forEach(([key, value]) => {
      if (key !== "id") {
        if (Array.isArray(value) && (key === "Type" || key === "Brigade" || key === "Class" || key === "Alignment")) {
          card[key] = value.join("/");
        } else {
          card[key] = value;
        }
      }
    });

    try {
      const { ManualAbilityService } = require("../services/ManualAbilityService");
      ManualAbilityService.syncCardManualAbilityFlag(card);
    } catch {
      card.hasManualAbility = false;
    }

    return card;
  }
}

module.exports = { CardFactory };